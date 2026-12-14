/**
 * Helpers for streaming artwork images through the download API.
 */
import { HttpError } from "./httpError.js";
import { assertPublicUrl } from "./outboundUrl.js";

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

/** Turn a title into a safe attachment filename base. */
export function slugifyFilename(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "artwork";
}

/** Map a MIME type to a file extension, defaulting to jpg. */
export function extForType(type: string): string {
  const map: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
    "image/svg+xml": "svg",
  };
  return map[type] || "jpg";
}

/**
 * Longest edge of the free-tier download. The paid tier gets the original.
 *
 * 2000px is a real photo — fine for a phone wallpaper, a social post or a
 * 6×8" print — while leaving a visible gap to the master, which for most
 * museum scans is 3000–6000px. The free tier is never enlarged: a master
 * that already fits is served as it is (and the app then offers no Master
 * File, since it would be the same picture).
 */
export const STANDARD_DOWNLOAD_WIDTH = 2000;

/** Pixel size of an artwork's master image, when the catalogue knows it. */
export interface ImageDimensions {
  width: number;
  height: number;
}

/** IIIF size segment in `{base}/{id}/{region}/{size}/{rotation}/{quality}.{fmt}`. */
const IIIF_PATH = /\/full\/(max|full|\d+,|,\d+|!\d+,\d+|pct:[\d.]+)\/(\d+)\//;

/**
 * The museum's full-size original for a stored web-copy URL, or null when the
 * URL already is the original (or its source has nothing larger).
 *
 * Ingest stores each museum's ready-made web copy, because that is what the
 * feed shows. For two sources that copy is small:
 *
 *   · The Met    `/CRDImages/<dept>/web-large/<file>`  ≈ 500–1000 px
 *                → `/CRDImages/<dept>/original/<file>`  (the master scan)
 *   · Cleveland  `<accession>_web.jpg`                  ≈ 900 px
 *                → `<accession>_print.jpg`               (≈ 3400 px, CMA's
 *                                                         largest JPEG)
 *
 * Without this, a Met or Cleveland "Master File" was the web copy: smaller
 * than the free Standard download, which only upscaled it.
 */
export function museumOriginalUrl(src: string): string | null {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  if (url.hostname === "images.metmuseum.org" && url.pathname.includes("/web-large/")) {
    url.pathname = url.pathname.replace("/web-large/", "/original/");
    return url.toString();
  }
  if (url.hostname === "openaccess-cdn.clevelandart.org" && /_web\.jpg$/i.test(url.pathname)) {
    url.pathname = url.pathname.replace(/_web\.jpg$/i, "_print.jpg");
    return url.toString();
  }
  return null;
}

/**
 * URLs to try for one download, best first: built from the museum's original
 * when we know where it is, then from the stored URL as a fallback (an
 * original that has moved or was never published must not break the
 * download). Duplicates are removed.
 */
export function downloadCandidates(
  src: string,
  publicBaseUrl: string,
  edge: number | null,
  dims?: ImageDimensions,
): string[] {
  const original = museumOriginalUrl(src);
  const urls = [
    ...(original ? [downloadImageUrl(original, publicBaseUrl, edge, dims)] : []),
    downloadImageUrl(src, publicBaseUrl, edge, dims),
  ];
  return [...new Set(urls)];
}

/**
 * Resolve the image URL for a download whose longest edge is at most `edge`
 * pixels.
 *
 * Every image family in the catalogue can be resized by URL alone, so neither
 * tier costs us any image processing — the upstream does the work:
 *
 *   · our IIIF proxy      → `?w=` / `?full=1`   (routes/image.ts)
 *   · a direct IIIF URL   → rewrite the size segment (`h` for portrait
 *                           masters of known size, so the long edge is capped)
 *   · Wikimedia Commons   → `?width=`
 *   · wsrv.nl             → `&w=&h=` (fit inside, never enlarged)
 *   · raw S3 / Flickr     → no width parameter of their own, so the standard
 *                           tier is routed through wsrv.nl (already used by the
 *                           frontend grid) and the paid tier gets the original
 *
 * `edge = null` means "largest available". When the master's size is known
 * and already fits inside `edge`, the original is returned unchanged: the
 * free tier never upscales.
 */
export function downloadImageUrl(
  src: string,
  publicBaseUrl: string,
  edge: number | null,
  dims?: ImageDimensions,
): string {
  if (!src) return src;
  const width =
    edge && dims && Math.max(dims.width, dims.height) <= edge ? null : edge;

  // Our own IIIF proxy — it already understands both tiers.
  const proxyPath = src.startsWith("/api/")
    ? `${publicBaseUrl.replace(/\/$/, "")}${src}`
    : src;
  if (proxyPath.includes("/api/image/")) {
    const url = new URL(proxyPath);
    url.searchParams.delete("w");
    url.searchParams.delete("full");
    if (width) url.searchParams.set("w", String(width));
    else url.searchParams.set("full", "1");
    return url.toString();
  }

  // wsrv.nl wrapper — unwrap first so the paid tier gets untouched bytes.
  if (src.includes("wsrv.nl")) {
    try {
      const original = new URL(src).searchParams.get("url");
      if (original) {
        return downloadImageUrl(decodeURIComponent(original), publicBaseUrl, width, dims);
      }
    } catch {
      /* fall through */
    }
  }

  // Wikimedia Commons — `Special:FilePath` serves the original with no width.
  if (src.includes("commons.wikimedia.org/wiki/Special:FilePath")) {
    const bare = src.replace(/([?&])width=\d+/g, "$1").replace(/[?&]$/, "");
    if (!width) return bare;
    return `${bare}${bare.includes("?") ? "&" : "?"}width=${width}`;
  }

  // A direct IIIF Image API URL — rewrite the size segment in place. `w,` and
  // `,h` are both IIIF level 1, so every server in the catalogue takes them.
  if (IIIF_PATH.test(src)) {
    const size = !width
      ? "max"
      : dims && dims.height > dims.width
        ? `,${width}`
        : `${width},`;
    return src.replace(IIIF_PATH, (_m, _size, rotation) => `/full/${size}/${rotation}/`);
  }

  // Raw S3 / Flickr / museum CDN — no native resize. Full size is the
  // original; the standard tier borrows wsrv.nl, which the frontend grid
  // already relies on. `w`+`h` fit the long edge; `we` never enlarges.
  if (!width) return src;
  return `https://wsrv.nl/?url=${encodeURIComponent(src)}&w=${width}&h=${width}&we&output=jpg&q=85`;
}

/**
 * Resolve the full-size image URL for download. Strips display-only transforms
 * (Wikimedia width, wsrv.nl thumbnails) so we fetch the original bytes.
 */
export function fullResImageUrl(src: string, publicBaseUrl: string): string {
  if (!src) return src;

  // wsrv.nl CDN wrapper used by the frontend grid — unwrap to the source URL.
  if (src.includes("wsrv.nl")) {
    try {
      const original = new URL(src).searchParams.get("url");
      if (original) return decodeURIComponent(original);
    } catch {
      /* fall through */
    }
  }

  if (src.includes("commons.wikimedia.org/wiki/Special:FilePath")) {
    return src.replace(/([?&])width=\d+/g, "$1").replace(/[?&]$/, "");
  }

  // Relative backend proxy path → absolute URL for server-side fetch.
  if (src.startsWith("/api/")) {
    return `${publicBaseUrl.replace(/\/$/, "")}${src}`;
  }

  return src;
}

/**
 * The first candidate URL that really serves an image — for handing a URL to
 * someone else to fetch (Printful's print file), where a dead link would fail
 * the order on their side. Opens each candidate and cancels the body once the
 * headers prove it's an image. Throws the last error when none works.
 */
export async function firstReachableImage(
  candidates: string[],
  trustedOrigin?: string,
  timeoutMs = 20_000,
): Promise<string> {
  let lastError: unknown = new Error("No image URL to try");
  for (const url of candidates) {
    try {
      const { response } = await openImageResponse(url, timeoutMs, trustedOrigin);
      void response.body?.cancel().catch(() => {});
      return url;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** Fetch image bytes server-side (no browser CORS restrictions). */
export async function fetchImageBytes(
  imageUrl: string,
  timeoutMs = 20_000,
): Promise<{ buffer: Buffer; contentType: string }> {
  const { response, contentType } = await openImageResponse(imageUrl, timeoutMs);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error("Image fetch returned an empty body");
  }
  return { buffer, contentType };
}

/** Redirect hops followed before giving up (Wikimedia FilePath uses one). */
const MAX_REDIRECTS = 5;

/**
 * Upstream types that can be streamed as an image. Some S3 buckets serve
 * real JPEGs as octet-stream; anything else (HTML error pages, metadata
 * service text) is refused rather than handed to the client as a download.
 */
function isImageType(type: string): boolean {
  const t = type.split(";")[0].trim().toLowerCase();
  return (
    t.startsWith("image/") ||
    t === "application/octet-stream" ||
    t === "binary/octet-stream"
  );
}

/**
 * Open an upstream image response for streaming through to the client.
 * Does not buffer the body — callers should pipe `response.body`.
 *
 * Every hop must resolve to a public address (utils/outboundUrl.ts), so a
 * database URL can't make this process fetch internal endpoints. Pass this
 * backend's own public URL as `trustedOrigin` when the image may be served by
 * our IIIF proxy.
 *
 * `timeoutMs` only covers time-to-first-byte (headers). Once streaming starts,
 * large masters can take longer without being aborted.
 */
export async function openImageResponse(
  imageUrl: string,
  timeoutMs = 90_000,
  trustedOrigin?: string,
): Promise<{ response: Response; contentType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let url = imageUrl;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await assertPublicUrl(url, trustedOrigin);
      res = await fetch(url, {
        headers: {
          ...BROWSER_HEADERS,
          Referer: safeOrigin(url),
        },
        redirect: "manual",
        signal: controller.signal,
      });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        url = new URL(location, url).toString();
        res = null;
        continue;
      }
      break;
    }

    if (!res) {
      throw new Error("Image fetch failed: too many redirects");
    }
    if (!res.ok) {
      throw new Error(`Image fetch failed: HTTP ${res.status}`);
    }
    if (!res.body) {
      throw new Error("Image fetch returned no body");
    }
    const contentType = res.headers.get("content-type") ?? "image/jpeg";
    if (!isImageType(contentType)) {
      void res.body.cancel().catch(() => {});
      throw new HttpError(502, `Image fetch returned ${contentType}, not an image`);
    }

    return { response: res, contentType };
  } finally {
    clearTimeout(timer);
  }
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin + "/";
  } catch {
    return url;
  }
}
