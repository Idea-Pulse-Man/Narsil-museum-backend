/**
 * Privacy Policy, Terms of Use and Support pages, plus "Email confirmed".
 *
 *   GET /privacy   GET /terms   GET /support   GET /confirmed
 *   (+ /legal/* for their CSS/image)
 *
 * The iOS app links to these and the same URLs go into App Store Connect, so
 * they must be up whenever the API is (App Review 5.1.1(i), 3.1.2, 1.5). They
 * used to live only on a separate Vercel site, which can go down on its own.
 *
 * /confirmed is where Supabase sends people after they tap the link in a
 * sign-up confirmation email (Supabase → Authentication → URL Configuration →
 * Site URL). Without it, that link ended on the disabled Vercel site.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Router } from "express";

export const LEGAL_PAGES = ["privacy", "terms", "support", "confirmed"] as const;

/**
 * `public/legal` for both layouts: `src/routes/legal.ts` under tsx in
 * development and `dist/src/routes/legal.js` in production.
 */
export function resolveLegalDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../public/legal"),
    path.resolve(here, "../../../public/legal"),
    path.resolve(process.cwd(), "public/legal"),
  ];
  return candidates.find((dir) => existsSync(path.join(dir, "privacy.html"))) ?? null;
}

export function legalRoutes(legalDir: string | null = resolveLegalDir()): Router {
  const router = Router();
  if (!legalDir) {
    console.warn("[legal] public/legal not found — /privacy, /terms and /support are off");
    return router;
  }
  router.use("/legal", express.static(legalDir, { maxAge: "1h", index: false }));
  for (const page of LEGAL_PAGES) {
    router.get(`/${page}`, (_req, res) => {
      res.set("Cache-Control", "public, max-age=3600");
      res.sendFile(path.join(legalDir, `${page}.html`));
    });
  }
  return router;
}
