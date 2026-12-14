import { Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CatalogService } from "../museum/catalog.js";
import type { ListResponse, Artwork } from "../types/domain.js";
import { getArtworkFromSupabase } from "../museum/supabaseArtwork.js";
import { env } from "../config/env.js";
import { maybeUser, optionalUser } from "../middleware/auth.js";
import { downloadLimiter } from "../middleware/rateLimit.js";
import { isSubscriber } from "../services/subscriptions.js";
import { museumSourceIdFromArtworkId } from "../museum/museumSource.js";
import {
  downloadCandidates,
  extForType,
  openImageResponse,
  slugifyFilename,
  STANDARD_DOWNLOAD_WIDTH,
} from "../utils/imageDownload.js";

/**
 * Artwork routes. The list endpoint returns the `{ data, total }` envelope the
 * museum-app client (`museum-app/src/lib/api.ts`) expects.
 */
export function artworkRoutes(catalog: CatalogService): Router {
  const router = Router();

  router.get("/", async (_req, res, next) => {
    try {
      const artworks = await catalog.listArtworks();
      const body: ListResponse<Artwork> = {
        data: artworks,
        total: artworks.length,
      };
      res.json(body);
    } catch (err) {
      next(err);
    }
  });

  /**
   * Stream the artwork image for download, in one of two tiers:
   *
   *   ?res=standard (default) — 2000px wide, free for everyone
   *   ?res=high               — the museum's largest master, Narsil Pro only
   *
   * Both are genuinely different files: the museum image servers resize on
   * request, so the free tier is a real downscale rather than the same bytes
   * under another name. Entitlement is checked here, server-side.
   *
   * Bytes are piped through (not buffered) so large masters don't sit in
   * process memory twice and time-to-first-byte stays snappy.
   */
  router.get("/:id/download", downloadLimiter, optionalUser, async (req, res, next) => {
    try {
      const { id } = req.params;
      const wantsHigh = req.query.res === "high";
      const artwork =
        (await catalog.getArtwork(id)) ?? (await getArtworkFromSupabase(id));

      if (!artwork) {
        res.status(404).json({
          error: "Not Found",
          message: `No artwork with id "${id}"`,
        });
        return;
      }

      if (artwork.origin === "artist-original") {
        res.status(403).json({
          error: "Forbidden",
          message: "Download needs the artist's permission",
        });
        return;
      }

      if (!artwork.image) {
        res.status(404).json({
          error: "Not Found",
          message: "This artwork has no image",
        });
        return;
      }

      if (wantsHigh) {
        // A museum work whose original was never recorded only has the
        // ~600-900px staged copy; selling that as the Master File would be
        // selling a thumbnail. The app hides the option for these works too.
        if (museumSourceIdFromArtworkId(artwork.id) && !artwork.sourceImage) {
          res.status(409).json({
            error: "Conflict",
            message: "The Master File for this work isn't available yet. The Standard download is.",
          });
          return;
        }
        const user = maybeUser(req);
        if (!user || !(await isSubscriber(user.id))) {
          res.status(402).json({
            error: "Payment Required",
            message: "Master File downloads are part of The Explorer's Guild.",
          });
          return;
        }
      }

      // Resolve from the museum's own URL — `artwork.image` is the 843px staged
      // copy, so serving it as "high resolution" would be a lie and asking
      // wsrv.nl for 2000px would just upscale it. For the Met and Cleveland
      // the stored URL is itself a web copy, so both tiers start from the
      // museum's original and fall back to the stored URL if that fails.
      const dims =
        artwork.imageWidth && artwork.imageHeight
          ? { width: artwork.imageWidth, height: artwork.imageHeight }
          : undefined;
      const candidates = downloadCandidates(
        artwork.sourceImage ?? artwork.image,
        env.publicBaseUrl,
        wantsHigh ? null : STANDARD_DOWNLOAD_WIDTH,
        dims,
      );
      // Waiting for the upstream's first byte. CloudFront gives up on us after
      // 30 s without a byte, so a museum original that hangs must give way to
      // the stored-copy fallback well before that, or the app only ever sees
      // CloudFront's 504. Once bytes flow, the body streams without a limit.
      const timeoutFor = (i: number) => (i < candidates.length - 1 ? 12_000 : 15_000);
      let opened: Awaited<ReturnType<typeof openImageResponse>> | null = null;
      let lastError: unknown = null;
      for (const [i, url] of candidates.entries()) {
        try {
          opened = await openImageResponse(url, timeoutFor(i), env.publicBaseUrl);
          break;
        } catch (err) {
          lastError = err;
          if (i < candidates.length - 1) {
            const reason = err instanceof Error ? err.message : String(err);
            console.warn(`[download] ${id}: original unavailable (${reason}), using the stored image`);
          }
        }
      }
      if (!opened) throw lastError;
      const { response, contentType } = opened;
      const ext = extForType(contentType);
      const filename =
        `${slugifyFilename(artwork.title)}` +
        `${wantsHigh ? "-hires" : ""}.${ext}`;

      res.setHeader("Content-Type", contentType);
      const len = response.headers.get("content-length");
      if (len) res.setHeader("Content-Length", len);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );

      // Node fetch body → Express response without buffering the whole file.
      await pipeline(
        Readable.fromWeb(
          response.body as import("node:stream/web").ReadableStream,
        ),
        res,
      );
    } catch (err) {
      if (!res.headersSent) next(err);
      else res.destroy(err instanceof Error ? err : undefined);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      // Same lookup as /download and checkout: the live cache first, then
      // the ingested catalog in Supabase.
      const artwork =
        (await catalog.getArtwork(req.params.id)) ??
        (await getArtworkFromSupabase(req.params.id));
      if (!artwork) {
        res.status(404).json({
          error: "Not Found",
          message: `No artwork with id "${req.params.id}"`,
        });
        return;
      }
      res.json(artwork);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
