import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LEGAL_PAGES, legalRoutes, resolveLegalDir } from "./legal.js";

describe("legal pages", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const app = express();
    app.use(legalRoutes());
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("finds public/legal", () => {
    expect(resolveLegalDir()).not.toBeNull();
  });

  it.each(LEGAL_PAGES)("serves /%s as HTML with contact details", async (page) => {
    const res = await fetch(`${base}/${page}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toContain("narsil.business@gmail.com");
    expect(html).toContain('href="/legal/styles.css"');
  });

  it("serves the stylesheet and crest the pages reference", async () => {
    const css = await fetch(`${base}/legal/styles.css`);
    expect(css.status).toBe(200);
    const crest = await fetch(`${base}/legal/narsil-crest.png`);
    expect(crest.status).toBe(200);
    expect(crest.headers.get("content-type")).toBe("image/png");
  });

  it("states what App Review checks for", async () => {
    const privacy = await (await fetch(`${base}/privacy`)).text();
    // 5.1.1(i): what is collected, sharing at an equal standard, deletion.
    expect(privacy).toMatch(/What we collect/);
    expect(privacy).toMatch(/same or an\s+equal standard/);
    expect(privacy).toMatch(/Delete\s+account/);
    const terms = await (await fetch(`${base}/terms`)).text();
    // 1.2: zero tolerance for objectionable content and abusive users.
    expect(terms).toMatch(/no tolerance for objectionable content or abusive\s+users/);
  });
});
