/**
 * Backfill the museum original (`source_image_url`) and its pixel size for
 * artworks ingested before those columns existed.
 * ---------------------------------------------------------------------------
 * ~6,400 live works (Met, Cleveland, Wellcome, Rijksmuseum) were staged
 * before `supabase/artwork-source-image.sql`. They only have the ~600-900px
 * S3 copy, so the app hides their Master File, the shop hides their prints,
 * and the backend refuses both (a 24×36" canvas from 600px is ~25 DPI). This
 * job asks each museum's public API for the work's original image and writes
 * the same values a fresh ingest would:
 *
 *   met-<objectID>  Met Collection API  → primaryImageSmall (web-large; the
 *                   backend maps it to /original/). No dimensions exposed.
 *   cma-<id>        CMA Open Access API → images.web.url (mapped to _print);
 *                   dimensions = the print rendition's, which is what the
 *                   Master File and the print file actually are.
 *   wc-<workId>     Wellcome Catalogue  → IIIF image id; dimensions from
 *                   info.json. Kept only when the image is public domain
 *                   (pdm); anything else is reported, never written.
 *   rijks-<slug>    Rijksmuseum Search + Linked Art → micr.io IIIF URL
 *                   (public-domain images only); dimensions from info.json.
 *
 * Only rows with a NULL `source_image_url` are touched, so it is safe to
 * re-run and resumes where it stopped. Run on the server, where the
 * service-role key is:
 *
 *   npm run backfill:sources:prod                     everything
 *   npm run backfill:sources:prod -- --source met     one museum
 *   npm run backfill:sources:prod -- --limit 50       a trial batch
 *   npm run backfill:sources:prod -- --dry-run        look, don't write
 *   npm run backfill:sources -- --dry-run --ids met-100,cma-100489
 *                                                     check given works only
 *                                                     (no database access)
 *
 * The backend's catalog cache refreshes within the hour; the app reads the
 * columns straight from Supabase, so the works reappear on next launch.
 */
import "dotenv/config";
import { env, SOURCE_DEFAULTS } from "../config/env.js";
import { supabaseAdmin } from "../services/supabaseAdmin.js";
import { fetchIiifDimensions } from "../museum/iiif.js";
import { RijksSource } from "../museum/rijks.js";
import { fetchJsonRetry, HttpStatusError } from "../utils/http.js";

type Prefix = "met" | "cma" | "wc" | "rijks";
const PREFIXES: Prefix[] = ["met", "cma", "wc", "rijks"];

interface Found {
  sourceImage: string;
  width: number | null;
  height: number | null;
}

/** null = nothing usable upstream (gone, no image, not public domain). */
type Lookup = (key: string) => Promise<Found | null>;

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const DRY_RUN = flag("dry-run");
const LIMIT = Number(option("limit") ?? 0) || Number.POSITIVE_INFINITY;
const ONLY = option("source") as Prefix | undefined;
/** Explicit ids instead of a database query (e.g. to test the lookups). */
const IDS = (option("ids") ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
/** Polite pacing: museum APIs are free and shared. ~4 requests in flight. */
const CONCURRENCY = 4;
const PAUSE_MS = 250;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const toInt = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

// ── Per-museum lookups ──────────────────────────────────────────────────────

const lookupMet: Lookup = async (objectId) => {
  const rec = await fetchJsonRetry<{
    isPublicDomain?: boolean;
    primaryImage?: string;
    primaryImageSmall?: string;
  }>(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${objectId}`);
  if (!rec.isPublicDomain) return null;
  const url = (rec.primaryImageSmall || rec.primaryImage || "").trim();
  return url ? { sourceImage: url, width: null, height: null } : null;
};

const lookupCma: Lookup = async (id) => {
  type Rendition = { url?: string; width?: string | number; height?: string | number };
  const { data } = await fetchJsonRetry<{
    data?: { share_license_status?: string; images?: Record<string, Rendition | null> };
  }>(`https://openaccess-api.clevelandart.org/api/artworks/${id}`);
  if (data?.share_license_status !== "CC0") return null;
  const web = data.images?.web?.url?.trim();
  if (!web) return null;
  const print = data.images?.print;
  return { sourceImage: web, width: toInt(print?.width), height: toInt(print?.height) };
};

const lookupWellcome: Lookup = async (workId) => {
  const work = await fetchJsonRetry<{
    items?: Array<{
      locations?: Array<{ locationType?: { id?: string }; url?: string; license?: { id?: string } }>;
    }>;
  }>(`${SOURCE_DEFAULTS.wellcome.api}/works/${workId}?include=items`);
  const image = (work.items ?? [])
    .flatMap((item) => item.locations ?? [])
    .find((loc) => loc.locationType?.id === "iiif-image");
  if (!image?.url || image.license?.id !== "pdm") return null;
  const identifier = /\/image\/([^/]+)/.exec(image.url)?.[1];
  if (!identifier) return null;
  const sourceImage =
    `${SOURCE_DEFAULTS.wellcome.iiif}/${identifier}/full/${env.ingest.imageWidth},/0/default.jpg`;
  const dims = await fetchIiifDimensions(sourceImage);
  return { sourceImage, width: dims?.width ?? null, height: dims?.height ?? null };
};

const rijks = new RijksSource(SOURCE_DEFAULTS.rijks.api, 1, env.ingest.imageWidth);
const lookupRijks: Lookup = async (slug) => {
  // Ids are slugified object numbers ("sk-a-4259" ← "SK-A-4259"). Object
  // numbers with dots or spaces don't round-trip; those are reported.
  const sourceImage = await rijks.imageUrlForObjectNumber(slug.toUpperCase());
  if (!sourceImage) return null;
  const dims = await fetchIiifDimensions(sourceImage);
  return { sourceImage, width: dims?.width ?? null, height: dims?.height ?? null };
};

const LOOKUPS: Record<Prefix, Lookup> = {
  met: lookupMet,
  cma: lookupCma,
  wc: lookupWellcome,
  rijks: lookupRijks,
};

// ── Job ─────────────────────────────────────────────────────────────────────

async function rowsToFill(prefix: Prefix): Promise<string[]> {
  if (IDS.length) return IDS.filter((id) => id.startsWith(`${prefix}-`));
  const ids: string[] = [];
  const PAGE = 1000;
  for (let from = 0; ids.length < LIMIT; from += PAGE) {
    const { data, error } = await supabaseAdmin()
      .from("artworks")
      .select("id")
      .is("source_image_url", null)
      .eq("hidden", false)
      .like("id", `${prefix}-%`)
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Could not list ${prefix} rows: ${error.message}`);
    ids.push(...(data ?? []).map((r) => (r as { id: string }).id));
    if (!data || data.length < PAGE) break;
  }
  return ids.slice(0, LIMIT === Number.POSITIVE_INFINITY ? undefined : LIMIT);
}

async function fill(prefix: Prefix): Promise<void> {
  const ids = await rowsToFill(prefix);
  console.log(`\n[${prefix}] ${ids.length} row(s) without a museum original`);
  const stats = { written: 0, unusable: [] as string[], failed: [] as string[] };

  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      const key = id.slice(prefix.length + 1);
      try {
        const found = await LOOKUPS[prefix](key);
        if (!found) {
          stats.unusable.push(id);
        } else if (!DRY_RUN) {
          const { error } = await supabaseAdmin()
            .from("artworks")
            .update({
              source_image_url: found.sourceImage,
              image_width: found.width,
              image_height: found.height,
            })
            .eq("id", id)
            .is("source_image_url", null);
          if (error) throw new Error(error.message);
          stats.written++;
        } else {
          stats.written++;
          if (stats.written <= 3) console.log(`  (dry run) ${id} → ${found.sourceImage}`);
        }
      } catch (err) {
        // A 404 means the museum no longer has the record: unusable, not an error.
        if (err instanceof HttpStatusError && err.status === 404) stats.unusable.push(id);
        else {
          stats.failed.push(id);
          console.warn(`  ${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const done = stats.written + stats.unusable.length + stats.failed.length;
      if (done % 100 === 0) console.log(`  …${done}/${ids.length}`);
      await sleep(PAUSE_MS);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  console.log(
    `[${prefix}] ${DRY_RUN ? "would write" : "wrote"} ${stats.written}, ` +
      `no usable original ${stats.unusable.length}, failed ${stats.failed.length}` +
      (stats.failed.length ? " (re-run to retry)" : ""),
  );
  if (stats.unusable.length) {
    console.log(
      `  No public-domain original upstream (these stay without Master File and prints;` +
        ` consider hiding them): ${stats.unusable.slice(0, 40).join(", ")}` +
        (stats.unusable.length > 40 ? ` … +${stats.unusable.length - 40} more` : ""),
    );
  }
}

async function main(): Promise<void> {
  if (ONLY && !PREFIXES.includes(ONLY)) {
    throw new Error(`--source must be one of ${PREFIXES.join(", ")}`);
  }
  for (const prefix of ONLY ? [ONLY] : PREFIXES) await fill(prefix);
}

main().catch((err) => {
  console.error("[backfill:sources] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
