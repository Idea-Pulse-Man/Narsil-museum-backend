import { describe, expect, it } from "vitest";
import {
  downloadCandidates,
  downloadImageUrl,
  extForType,
  museumOriginalUrl,
  slugifyFilename,
} from "./imageDownload.js";

const BASE = "https://api.example.com";

describe("downloadImageUrl", () => {
  it("sizes our own IIIF proxy by query string", () => {
    expect(downloadImageUrl("/api/image/V0006724?w=800", BASE, 2000)).toBe(
      `${BASE}/api/image/V0006724?w=2000`,
    );
    expect(downloadImageUrl("/api/image/V0006724?w=800", BASE, null)).toBe(
      `${BASE}/api/image/V0006724?full=1`,
    );
  });

  it("rewrites the size segment of a direct IIIF URL", () => {
    const src = "https://iiif.micr.io/abc/full/843,/0/default.jpg";
    expect(downloadImageUrl(src, BASE, 2000)).toBe(
      "https://iiif.micr.io/abc/full/2000,/0/default.jpg",
    );
    expect(downloadImageUrl(src, BASE, null)).toBe(
      "https://iiif.micr.io/abc/full/max/0/default.jpg",
    );
  });

  it("unwraps wsrv.nl so the original is fetched", () => {
    const original = "https://bucket.s3.amazonaws.com/art.jpg";
    const wrapped = `https://wsrv.nl/?url=${encodeURIComponent(original)}&w=400`;
    expect(downloadImageUrl(wrapped, BASE, null)).toBe(original);
  });

  it("routes the free tier of raw S3 images through wsrv.nl, never enlarged", () => {
    const src = "https://bucket.s3.amazonaws.com/art.jpg";
    expect(downloadImageUrl(src, BASE, 2000)).toBe(
      `https://wsrv.nl/?url=${encodeURIComponent(src)}&w=2000&h=2000&we&output=jpg&q=85`,
    );
  });

  it("serves the original when a known master already fits the free tier", () => {
    const iiif = "https://iiif.wellcomecollection.org/image/V1/full/843,/0/default.jpg";
    const small = { width: 1390, height: 1241 };
    expect(downloadImageUrl(iiif, BASE, 2000, small)).toBe(
      "https://iiif.wellcomecollection.org/image/V1/full/max/0/default.jpg",
    );
    const s3 = "https://bucket.s3.amazonaws.com/art.jpg";
    expect(downloadImageUrl(s3, BASE, 2000, small)).toBe(s3);
  });

  it("caps the long edge of portrait IIIF masters by height", () => {
    const iiif = "https://iiif.micr.io/abc/full/843,/0/default.jpg";
    expect(downloadImageUrl(iiif, BASE, 2000, { width: 3000, height: 4500 })).toBe(
      "https://iiif.micr.io/abc/full/,2000/0/default.jpg",
    );
    expect(downloadImageUrl(iiif, BASE, 2000, { width: 4500, height: 3000 })).toBe(
      "https://iiif.micr.io/abc/full/2000,/0/default.jpg",
    );
  });
});

describe("museumOriginalUrl", () => {
  it("maps the Met's web-large copy to its original scan", () => {
    expect(
      museumOriginalUrl("https://images.metmuseum.org/CRDImages/dp/web-large/DP801420.jpg"),
    ).toBe("https://images.metmuseum.org/CRDImages/dp/original/DP801420.jpg");
  });

  it("maps Cleveland's web JPEG to its print JPEG", () => {
    expect(
      museumOriginalUrl("https://openaccess-cdn.clevelandart.org/1915.680/1915.680_web.jpg"),
    ).toBe("https://openaccess-cdn.clevelandart.org/1915.680/1915.680_print.jpg");
  });

  it("leaves everything else alone", () => {
    expect(
      museumOriginalUrl("https://images.metmuseum.org/CRDImages/dp/original/DP801420.jpg"),
    ).toBeNull();
    expect(museumOriginalUrl("https://iiif.micr.io/abc/full/843,/0/default.jpg")).toBeNull();
    expect(museumOriginalUrl("/api/image/V0006724?w=800")).toBeNull();
    expect(museumOriginalUrl("not a url")).toBeNull();
  });
});

describe("downloadCandidates", () => {
  const met = "https://images.metmuseum.org/CRDImages/dp/web-large/DP801420.jpg";
  const metOriginal = "https://images.metmuseum.org/CRDImages/dp/original/DP801420.jpg";

  it("tries the museum original first, then the stored copy", () => {
    expect(downloadCandidates(met, BASE, null)).toEqual([metOriginal, met]);
    expect(downloadCandidates(met, BASE, 2000)).toEqual([
      `https://wsrv.nl/?url=${encodeURIComponent(metOriginal)}&w=2000&h=2000&we&output=jpg&q=85`,
      `https://wsrv.nl/?url=${encodeURIComponent(met)}&w=2000&h=2000&we&output=jpg&q=85`,
    ]);
  });

  it("has a single candidate when the stored URL is already the original", () => {
    const iiif = "https://iiif.micr.io/abc/full/843,/0/default.jpg";
    expect(downloadCandidates(iiif, BASE, null)).toEqual([
      "https://iiif.micr.io/abc/full/max/0/default.jpg",
    ]);
  });
});

describe("filename helpers", () => {
  it("slugifies titles and maps content types", () => {
    expect(slugifyFilename("The Night Watch (1642)")).toBe("the-night-watch-1642");
    expect(slugifyFilename("!!!")).toBe("artwork");
    expect(extForType("image/png")).toBe("png");
    expect(extForType("application/octet-stream")).toBe("jpg");
  });
});
