/**
 * Canvas checkout — the payment → fulfillment pipeline.
 * ---------------------------------------------------------------------------
 *  1. createCheckout: validates artwork + delivery address, computes the price
 *     SERVER-side, inserts a `canvas_orders` row (status `pending_payment`)
 *     and returns a Stripe PaymentIntent client secret for the app to pay.
 *  2. finalizeOrder: after Stripe reports success (webhook and/or the app's
 *     finalize call — both run it, it's idempotent), verifies the
 *     PaymentIntent, claims the order, and creates the Printful order.
 *
 * Order lifecycle: pending_payment → paid → submitted (Printful accepted)
 *                                        ↘ fulfillment_failed (retryable)
 */
import type Stripe from "stripe";
import { env } from "../config/env.js";
import type { CatalogService } from "../museum/catalog.js";
import { getArtworkFromSupabase } from "../museum/supabaseArtwork.js";
import { museumSourceIdFromArtworkId } from "../museum/museumSource.js";
import { downloadCandidates, firstReachableImage } from "../utils/imageDownload.js";
import { HttpError } from "../utils/httpError.js";
import { cleanReceiptEmail } from "../utils/email.js";
import { supabaseAdmin } from "./supabaseAdmin.js";
import { getStripe } from "./stripe.js";
import {
  isCanvasSize,
  isProductType,
  MAX_ARTIST_SHARE_PCT,
  priceForSize,
  productAllowed,
  PRODUCTS,
  stripeFee,
  type CanvasSize,
  type ProductType,
} from "./pricing.js";
import { buildRecipient, type AddressRow } from "./recipient.js";
import { createPrintfulOrder, getPrintfulOrder, resolveVariantId } from "./printful.js";
import { assertCanvasSellable } from "./sellability.js";
import { notifyAdmins } from "./push.js";

export interface AuthedUser {
  id: string;
  email?: string;
}

export interface CheckoutInput {
  artworkId: string;
  size: string;
  addressId: string;
  /** "canvas" (default — older app builds don't send it) or "poster". */
  product?: string;
  /**
   * Where Stripe sends the receipt when the buyer has no account email — a
   * guest checking out without signing up (App Review 5.1.1(v): buying must
   * not require registration). Ignored when the account has an email.
   */
  receiptEmail?: string;
}

export interface CheckoutIntent {
  orderId: string;
  clientSecret: string;
  amount: number;
  currency: string;
  /** What the customer pays. Canvas has no subscriber discount. */
  price: number;
  /** Same as `price` — kept so older app builds still parse the intent. */
  listPrice: number;
  /** Always 0. Canvas is full price for everyone. */
  discountPct: number;
  /**
   * Stripe publishable key matching the secret key that created this
   * PaymentIntent (STRIPE_PUBLISHABLE_KEY). Absent when unset; the app then
   * uses the key from its build.
   */
  publishableKey?: string;
}

interface OrderRow {
  id: string;
  user_id: string;
  artwork_id: string;
  size: string;
  /** Missing on databases without supabase/posters.sql — means canvas. */
  product?: string | null;
  price: number;
  status: string;
  address_id: string | null;
  stripe_payment_intent_id: string | null;
  printful_order_id: string | null;
}

// `*` rather than a column list so a database without the `product` column
// (supabase/posters.sql not run yet) keeps working for canvas orders.
const ORDER_COLUMNS = "*";

const productOf = (order: OrderRow): ProductType =>
  order.product && isProductType(order.product) ? order.product : "canvas";

const ADDRESS_COLUMNS =
  "id, label, recipient_name, phone, line1, line2, city, region, postal_code, country";

async function loadAddress(
  addressId: string,
  userId: string,
): Promise<AddressRow> {
  const { data, error } = await supabaseAdmin()
    .from("addresses")
    .select(ADDRESS_COLUMNS)
    .eq("id", addressId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new HttpError(502, `Address lookup failed: ${error.message}`);
  if (!data) throw new HttpError(400, "Delivery address not found.");
  return data as AddressRow;
}

async function loadArtwork(catalog: CatalogService, artworkId: string) {
  const artwork =
    (await catalog.getArtwork(artworkId)) ??
    (await getArtworkFromSupabase(artworkId));
  if (!artwork) throw new HttpError(404, `No artwork with id "${artworkId}"`);
  return artwork;
}

/**
 * Revenue split for artist originals — mirrors the old client-side logic but
 * reads the artist's opt-in + share straight from Supabase.
 *
 * The artist's share is computed from the list price (which is also what
 * the customer pays — canvas has no subscriber discount). Artists can edit
 * their own `artists` row, so the stored percentage is untrusted and is
 * clamped to MAX_ARTIST_SHARE_PCT here.
 */
async function revenueSplit(
  origin: string,
  artistId: string,
  product: ProductType,
  size: CanvasSize,
  listPrice: number,
  paidPrice: number,
): Promise<{ artistCut: number | null; platformCut: number | null }> {
  if (origin !== "artist-original") return { artistCut: null, platformCut: null };
  const { data } = await supabaseAdmin()
    .from("artists")
    .select("sell_opt_in, revenue_share_pct")
    .eq("id", artistId)
    .maybeSingle();
  if (!data?.sell_opt_in) return { artistCut: null, platformCut: null };
  const stored = (data.revenue_share_pct as number | null) ?? MAX_ARTIST_SHARE_PCT;
  const pct = Math.min(Math.max(stored, 0), MAX_ARTIST_SHARE_PCT);
  if (pct !== stored) {
    console.warn(
      `[checkout] artist ${artistId} has revenue_share_pct ${stored}; ` +
        `capped at ${pct}%.`,
    );
  }
  const artistCut = Math.round(listPrice * (pct / 100) * 100) / 100;
  const platformCut = Math.round((paidPrice - artistCut) * 100) / 100;

  // platform_cut is gross; Printful and Stripe still come out of it.
  const net = platformCut - PRODUCTS[product].landedCost[size] - stripeFee(paidPrice);
  if (net < 0) {
    console.error(
      `[checkout] artist ${artistId} at ${pct}% leaves Narsil ` +
        `${net.toFixed(2)} after print, shipping and Stripe (paid ${paidPrice}).`,
    );
  }
  return { artistCut, platformCut };
}

/**
 * Step 1 — create the pending order + PaymentIntent. Everything that could
 * block fulfillment (config, address, variant) is validated HERE, so the
 * customer can't pay for an order we can't fulfil.
 */
export async function createCheckout(
  catalog: CatalogService,
  user: AuthedUser,
  input: CheckoutInput,
): Promise<CheckoutIntent> {
  if (!isCanvasSize(input.size)) {
    throw new HttpError(400, `Unknown canvas size "${input.size}".`);
  }
  if (!input.addressId) {
    throw new HttpError(400, "A delivery address is required.");
  }
  if (!env.printful.apiKey) {
    throw new HttpError(503, "Printful is not configured (PRINTFUL_API_KEY).");
  }
  const stripe = getStripe(); // 503s early when Stripe is unconfigured

  const size: CanvasSize = input.size;
  const product = input.product ?? "canvas";
  if (!isProductType(product)) {
    throw new HttpError(400, `Unknown product "${product}".`);
  }
  await assertCanvasSellable(input.artworkId);
  const artwork = await loadArtwork(catalog, input.artworkId);
  if (!productAllowed(product, artwork.origin)) {
    throw new HttpError(400, `This artwork isn't available as a ${product}.`);
  }
  // A museum work without its recorded original only has the ~600-900px
  // staged copy: about 25 DPI on a large canvas. Refuse before charging; the
  // app hides Acquire for these works, and `backfill:sources` restores them.
  if (museumSourceIdFromArtworkId(artwork.id) && !artwork.sourceImage) {
    throw new HttpError(409, "This work isn't available as a print right now.");
  }
  const address = await loadAddress(input.addressId, user.id);
  // Guests have no account email; they may give one just for the receipt.
  const receiptEmail = user.email ?? cleanReceiptEmail(input.receiptEmail);
  buildRecipient(address, receiptEmail); // validate deliverability before paying
  await resolveVariantId(size, product); // validate the Printful variant exists

  const listPrice = priceForSize(artwork.id, size, product, artwork.origin);
  const price = listPrice;
  const discountPct = 0;

  const { artistCut, platformCut } = await revenueSplit(
    artwork.origin,
    artwork.artistId,
    product,
    size,
    listPrice,
    price,
  );

  const { data: order, error } = await supabaseAdmin()
    .from("canvas_orders")
    .insert({
      user_id: user.id,
      artwork_id: artwork.id,
      size,
      price,
      list_price: listPrice,
      discount_pct: discountPct,
      status: "pending_payment",
      address_id: address.id,
      currency: env.checkout.currency,
      // Only written for posters, so canvas checkout keeps working on a
      // database where supabase/posters.sql hasn't been run yet.
      ...(product !== "canvas" ? { product } : {}),
      ...(artistCut != null ? { artist_cut: artistCut } : {}),
      ...(platformCut != null ? { platform_cut: platformCut } : {}),
    })
    .select("id")
    .single();
  if (error || !order) {
    throw new HttpError(502, `Could not create the order: ${error?.message}`);
  }

  const amount = Math.round(price * 100);
  let intent: Stripe.PaymentIntent;
  try {
    intent = await stripe.paymentIntents.create({
      amount,
      currency: env.checkout.currency,
      automatic_payment_methods: { enabled: true },
      description:
        `Narsil ${product} — ${artwork.title} (${size})` +
        (discountPct ? ` — Pro ${discountPct}% off` : ""),
      ...(receiptEmail ? { receipt_email: receiptEmail } : {}),
      metadata: {
        order_id: order.id,
        artwork_id: artwork.id,
        size,
        product,
        user_id: user.id,
        list_price: String(listPrice),
        discount_pct: String(discountPct),
      },
    });
  } catch (err) {
    // No payment can ever arrive for this row — remove it rather than leaving
    // a dead pending_payment order behind.
    await supabaseAdmin().from("canvas_orders").delete().eq("id", order.id);
    throw err;
  }

  const { error: linkError } = await supabaseAdmin()
    .from("canvas_orders")
    .update({ stripe_payment_intent_id: intent.id })
    .eq("id", order.id);
  if (linkError) {
    // Without the link no finalize call could ever verify this payment, so
    // the customer would be charged for an order that never ships. Void the
    // intent before anyone can pay it.
    console.error(
      `[checkout] order ${order.id}: could not link payment ${intent.id}: ${linkError.message}`,
    );
    await stripe.paymentIntents.cancel(intent.id).catch((err: unknown) => {
      console.error(
        `[checkout] order ${order.id}: cancelling unlinked payment ${intent.id} failed: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    });
    await supabaseAdmin().from("canvas_orders").delete().eq("id", order.id);
    throw new HttpError(502, "Could not start the payment. Please try again.");
  }

  return {
    orderId: order.id as string,
    clientSecret: intent.client_secret as string,
    amount,
    currency: env.checkout.currency,
    price,
    listPrice,
    discountPct,
    ...(env.stripe.publishableKey ? { publishableKey: env.stripe.publishableKey } : {}),
  };
}

/**
 * Stripe keys that can't work together, reported once at boot (pm2 logs).
 * A live secret key with a test publishable key (or the reverse) makes every
 * payment sheet fail.
 */
export function stripeConfigProblems(): string[] {
  const { secretKey, publishableKey } = env.stripe;
  if (!secretKey || !publishableKey) return [];
  const mode = (key: string) => (/_live_/.test(key) ? "live" : /_test_/.test(key) ? "test" : "?");
  if (!publishableKey.startsWith("pk_")) {
    return ["STRIPE_PUBLISHABLE_KEY must start with pk_ (it's the publishable key, not the secret)."];
  }
  return mode(secretKey) === mode(publishableKey)
    ? []
    : [
        `STRIPE_SECRET_KEY is ${mode(secretKey)} but STRIPE_PUBLISHABLE_KEY is ` +
          `${mode(publishableKey)}: every payment will fail. Use keys of the same mode.`,
      ];
}

export interface OrderStatus {
  orderId: string;
  status: string;
  printfulOrderId: string | null;
}

function toStatus(order: OrderRow): OrderStatus {
  return {
    orderId: order.id,
    status: order.status,
    printfulOrderId: order.printful_order_id,
  };
}

async function loadOrder(orderId: string, userId?: string): Promise<OrderRow> {
  let query = supabaseAdmin()
    .from("canvas_orders")
    .select(ORDER_COLUMNS)
    .eq("id", orderId);
  if (userId) query = query.eq("user_id", userId);
  const { data, error } = await query.maybeSingle();
  if (error) throw new HttpError(502, `Order lookup failed: ${error.message}`);
  if (!data) throw new HttpError(404, "Order not found.");
  return data as OrderRow;
}

/** Read an order's fulfillment status. Scoped to the owner unless omitted (admin). */
export async function getOrderStatus(
  orderId: string,
  userId?: string,
): Promise<OrderStatus> {
  return toStatus(await loadOrder(orderId, userId));
}

/**
 * Step 2 — verify the payment with Stripe, then create the Printful order.
 * Idempotent and race-safe: the Stripe webhook and the app's finalize call can
 * both run it; only the caller that wins the `pending_payment →
 * paid` claim talks to Printful. Pass `userId` for app calls (ownership
 * check); the webhook omits it.
 *
 * The webhook also passes the PaymentIntent id from the event. It is used
 * only when the order row has no linked intent, and only when the intent's
 * own metadata names this order — so a paid customer is never stranded by a
 * lost link write.
 */
export async function finalizeOrder(
  catalog: CatalogService,
  orderId: string,
  userId?: string,
  paymentIntentId?: string,
): Promise<OrderStatus> {
  const order = await loadOrder(orderId, userId);

  // Terminal / already-fulfilled states — nothing to do.
  if (["submitted", "completed", "shipped", "cancelled"].includes(order.status)) {
    return toStatus(order);
  }
  const linkedIntentId = order.stripe_payment_intent_id ?? paymentIntentId;
  if (!linkedIntentId) {
    throw new HttpError(409, "This order has no payment attached.");
  }

  const intent = await getStripe().paymentIntents.retrieve(linkedIntentId);
  if (intent.status !== "succeeded") {
    throw new HttpError(402, "Payment has not completed for this order.");
  }
  // Only a payment for THIS order, for its full price, may reach Printful.
  // An intent adopted from the webhook must name the order explicitly.
  const expectedAmount = Math.round(order.price * 100);
  const adopted = !order.stripe_payment_intent_id;
  if (
    intent.amount_received !== expectedAmount ||
    (intent.metadata?.order_id && intent.metadata.order_id !== order.id) ||
    (adopted && intent.metadata?.order_id !== order.id)
  ) {
    console.error(
      `[checkout] order ${order.id}: payment ${intent.id} received ` +
        `${intent.amount_received}, expected ${expectedAmount}; not sent to Printful.`,
    );
    throw new HttpError(402, "The payment doesn't match this order.");
  }

  // Claim the order. Exactly one concurrent caller gets rows back here; the
  // rest see the claim fail and simply report the current status. An order
  // stuck in `paid` (crash mid-fulfillment) is surfaced by fulfillment_error
  // and can be reset to `fulfillment_failed` to retry.
  const { data: claimed, error: claimError } = await supabaseAdmin()
    .from("canvas_orders")
    .update({
      status: "paid",
      paid_at: new Date().toISOString(),
      ...(adopted ? { stripe_payment_intent_id: intent.id } : {}),
    })
    .eq("id", order.id)
    .in("status", ["pending_payment", "fulfillment_failed"])
    .select(ORDER_COLUMNS);
  if (claimError) {
    throw new HttpError(502, `Could not update the order: ${claimError.message}`);
  }
  if (!claimed || claimed.length === 0) {
    return toStatus(await loadOrder(orderId));
  }

  try {
    if (!order.address_id) {
      throw new HttpError(409, "This order has no delivery address.");
    }
    const address = await loadAddress(order.address_id, order.user_id);
    const recipient = buildRecipient(address, intent.receipt_email ?? undefined);

    await assertCanvasSellable(order.artwork_id);
    const artwork = await loadArtwork(catalog, order.artwork_id);
    if (!artwork.image) {
      throw new HttpError(409, "This artwork has no print image.");
    }
    // The print file must come from the museum master, not the 843px staged
    // copy — a 24×36" canvas printed from 843px is roughly 24 DPI. For the
    // Met and Cleveland the stored URL is a ~500–900px web copy, so the
    // museum's original is tried first (and checked, since Printful fetches
    // it later and a dead link would fail the order there).
    const imageUrl = await firstReachableImage(
      downloadCandidates(artwork.sourceImage ?? artwork.image, env.publicBaseUrl, null),
      env.publicBaseUrl,
    );

    // Printful's external_id is unique per store. If an earlier attempt got
    // through (a timeout after Printful accepted it, a crash before we saved
    // the id), adopt that order instead of failing on a duplicate forever.
    const existing = await getPrintfulOrder(order.id);
    if (existing && (existing.status === "failed" || existing.status === "canceled")) {
      throw new HttpError(
        409,
        `Printful already has a ${existing.status} order for this — fix or ` +
          `resubmit it in the Printful dashboard.`,
      );
    }
    if (existing) {
      console.log(`[checkout] order ${order.id}: adopting existing Printful order #${existing.id}`);
    }
    const printful =
      existing ??
      (await createPrintfulOrder({
        externalId: order.id,
        recipient,
        size: order.size as CanvasSize,
        product: productOf(order),
        imageUrl,
      }));

    const { data: updated } = await supabaseAdmin()
      .from("canvas_orders")
      .update({
        status: "submitted",
        printful_order_id: String(printful.id),
        fulfillment_error: null,
      })
      .eq("id", order.id)
      .select(ORDER_COLUMNS)
      .single();

    console.log(
      `[checkout] order ${order.id} paid + submitted to Printful (#${printful.id}, ${printful.status})`,
    );
    if (printful.cost != null) await recordPrintfulCost(order, printful.cost);
    // Orders wait in Printful as drafts until someone confirms them.
    void notifyAdmins({
      title: "New paid order",
      body:
        `${order.size} ${productOf(order)} · $${order.price}` +
        (env.printful.confirmOrders ? " — sent to Printful." : " — confirm it in Printful."),
      data: { type: "admin_orders" },
    });
    return toStatus((updated as OrderRow) ?? { ...order, status: "submitted" });
  } catch (err) {
    // Payment IS captured — record the failure so fulfillment can be retried
    // (another finalize call re-claims from `fulfillment_failed`).
    const message = err instanceof Error ? err.message : "Unknown error";
    await supabaseAdmin()
      .from("canvas_orders")
      .update({ status: "fulfillment_failed", fulfillment_error: message })
      .eq("id", order.id);
    console.error(`[checkout] order ${order.id} fulfillment failed: ${message}`);
    // The customer has paid; someone has to act on this. notifyAdmins never
    // throws (it logs its own failures).
    void notifyAdmins({
      title: "Paid order needs attention",
      body: `${order.size} ${productOf(order)} · $${order.price} — fulfilment failed: ${message.slice(0, 120)}`,
      data: { type: "admin_orders" },
    });
    throw err instanceof HttpError
      ? err
      : new HttpError(502, `Fulfillment failed: ${message}`);
  }
}

/**
 * Log the real margin on a fulfilled order — Printful's actual bill (print,
 * shipping to the customer's real address, tax) against what the customer
 * paid — and store the bill on the order. The pricing table in pricing.ts is
 * an estimate; this is the number to check it against. Best-effort: a
 * missing `printful_cost` column (supabase/canvas-margin-guard.sql) never
 * blocks fulfillment.
 */
async function recordPrintfulCost(order: OrderRow, cost: number): Promise<void> {
  const net = order.price - cost - stripeFee(order.price);
  const line =
    `[margin] order ${order.id} (${productOf(order)} ${order.size}): paid ${order.price}, ` +
    `Printful ${cost}, Stripe ~${stripeFee(order.price)} → net ${net.toFixed(2)}`;
  if (net < 0) console.error(`${line} — LOSS`);
  else console.log(line);

  const { error } = await supabaseAdmin()
    .from("canvas_orders")
    .update({ printful_cost: cost })
    .eq("id", order.id);
  if (error) console.warn(`[margin] could not store printful_cost: ${error.message}`);
}
