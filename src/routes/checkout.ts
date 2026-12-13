/**
 * Canvas checkout routes. All need a Supabase session — which every app user
 * has: guests get an anonymous one, so they can order without registering.
 *
 *   POST /api/checkout/payment-intent        — price the order server-side,
 *     create the pending canvas_orders row + Stripe PaymentIntent, return the
 *     client secret the app pays with.
 *   POST /api/checkout/orders/:id/finalize   — after Stripe.js reports success,
 *     verify the payment and submit the Printful order. Idempotent — the
 *     Stripe webhook does the same thing, whichever runs first wins.
 *   GET  /api/checkout/orders/:id            — fulfillment status polling.
 */
import { Router } from "express";
import type { CatalogService } from "../museum/catalog.js";
import { authedUser, requireUserFor } from "../middleware/auth.js";
import {
  createCheckout,
  finalizeOrder,
  getOrderStatus,
} from "../services/checkout.js";

export function checkoutRoutes(catalog: CatalogService): Router {
  const router = Router();
  // Only reached without any session (e.g. offline at launch) — guests have one.
  router.use(requireUserFor("Couldn't start checkout. Close and reopen Narsil, then try again."));

  router.post("/payment-intent", async (req, res, next) => {
    try {
      const { artworkId, size, addressId, product, receiptEmail } = (req.body ??
        {}) as {
        artworkId?: string;
        size?: string;
        addressId?: string;
        product?: string;
        receiptEmail?: string;
      };
      if (!artworkId || !size || !addressId) {
        res.status(400).json({
          error: "Bad Request",
          message: "artworkId, size and addressId are required.",
        });
        return;
      }
      const intent = await createCheckout(catalog, authedUser(req), {
        artworkId,
        size,
        addressId,
        product,
        receiptEmail,
      });
      res.json(intent);
    } catch (err) {
      next(err);
    }
  });

  router.post("/orders/:id/finalize", async (req, res, next) => {
    try {
      const status = await finalizeOrder(
        catalog,
        req.params.id,
        authedUser(req).id,
      );
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  router.get("/orders/:id", async (req, res, next) => {
    try {
      res.json(await getOrderStatus(req.params.id, authedUser(req).id));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
