// The PDF proof as staging runs it, against the built site. The real server (server/index.ts) is started
// on dist/web with staging settings and PDF_PROOF=on, and the project-installed headless Chromium shell makes the
// PDF from the site's own page:
//   - nothing runs at start-up; the first GET /pdf-proof.pdf starts the run and GET /health then shows its result;
//   - the run makes five PDFs of exactly two pages from one fixed example scenario, and the address then answers
//     with the last of them;
//   - the browser reaches the server's own origin and Google's two font hosts, and nothing else: a request to any
//     other address is aborted before it leaves, and no other host name resolves.
// The site's page arrives with a Content-Security-Policy whose
// `connect-src 'self'` refuses a fetch to another origin inside the page, before any request exists for the
// PDF maker's guard to see. So the guard is shown in two places:
//   - alone, on a plain page of this file's own that carries no policy, with three assertions
//     (each fetch fails, the other server hears nothing, the guard's record holds each as refused);
//   - on the site's own page, where the policy refuses the same fetches first (a violation naming connect-src,
//     the other server hearing nothing) and a navigation, which no policy governs, is stopped and recorded by
//     the guard.
// In both the context is made by openGuardedContext, the function the PDF maker itself uses.
// What the run measured is logged in full. Run `npm run build` first. A run needs the network (Google Fonts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Browser, Page } from "playwright-core";
import { startServer, WEB_DIR, type RunningApp } from "../server/index.ts";
import { PAGE_FILE } from "../server/static.ts";
import { countPdfPages, launchBrowser, openGuardedContext } from "../server/pdf_maker.ts";
import { PDF_PROOF_PATH, PROOF_RENDERS, type PdfProofStatus } from "../server/pdf_proof.ts";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= "0";

let app: RunningApp;

beforeAll(async () => {
  const built = path.join(WEB_DIR, PAGE_FILE);
  if (!existsSync(built)) throw new Error(`${built} is missing: run npm run build first`);
  app = await startServer({
    port: 0,
    // The sandbox is one fixed setting. Off here, as on the host: CI's machine cannot start it either.
    env: {
      NODE_ENV: "staging",
      ADAPTERS: "none",
      PDF_PROOF: "on",
      PDF_BROWSER_SANDBOX: "off",
    },
  });
});

afterAll(async () => {
  await app?.close();
});

const proofStatus = async (): Promise<PdfProofStatus> =>
  ((await (await fetch(`${app.url}/health`)).json()) as { pdfProof: PdfProofStatus }).pdfProof;

describe("the PDF proof against the built site", () => {
  it("nothing has run at start-up", async () => {
    expect(await proofStatus()).toEqual({ state: "not run", runs: 0, path: PDF_PROOF_PATH, result: null });
  });

  it("the first request starts it; /health shows five two-page PDFs; the address then answers with the PDF", async () => {
    const first = await fetch(app.url + PDF_PROOF_PATH);
    expect(first.status).toBe(202);
    await first.text();

    let status = await proofStatus();
    const waitUntil = performance.now() + 180_000;
    while (status.state !== "done" && performance.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 500));
      status = await proofStatus();
    }
    console.log(`---- the proof's result ----\n${JSON.stringify(status.result, null, 2)}`);
    expect(status.state).toBe("done");
    expect(status.runs).toBe(1);
    const result = status.result!;
    expect(result.failure, "no failure").toBeNull();
    expect(result.ok).toBe(true);
    expect(result.renders.length).toBe(PROOF_RENDERS);
    for (const r of result.renders) {
      expect(r.pages).toBe(2);
      expect(r.bytes).toBeGreaterThan(30_000);
    }
    expect(result.browser.sandbox).toBe("off");
    expect(result.browser.version).toBeTruthy();
    // The two characters the page draws its marks with each have a glyph on this machine: a line for each, and
    // beside them the check's own cross-check, which agreed (its two references were drawn alike).
    expect(result.glyphs).toEqual({
      characters: { "U+2713": "has a glyph", "U+2715": "has a glyph" },
      crossCheck: "agree",
      references: ["U+FFFF", "U+FFFE"],
      checked: ["U+2713", "U+2715"],
      missing: [],
    });
    // Both of the page's typefaces loaded: the proof makes its PDFs as the send route does, and requires them.
    expect(result.fonts).toEqual({ loaded: ["DM Sans", "IBM Plex Mono"], notLoaded: [] });

    // Only the own origin and the two font hosts were asked for anything, and nothing had to be blocked.
    const own = new URL(app.url).host;
    for (const host of Object.keys(result.requests.allowed))
      expect([own, "fonts.googleapis.com", "fonts.gstatic.com"], host).toContain(host);
    expect(result.requests.allowed[own]).toBeGreaterThanOrEqual(PROOF_RENDERS);
    expect(result.requests.blocked, "requests the page made that were blocked").toEqual({});
    // The page's typefaces came through the block (this needs the network).
    expect(result.requests.allowed["fonts.googleapis.com"] ?? 0).toBeGreaterThan(0);
    expect(result.fonts?.loaded.length ?? 0).toBeGreaterThan(0);

    // Memory: this server's own is always measured; the browser's processes are on Linux (CI and the host).
    expect(result.memory.atRest.serverMb).toBeGreaterThan(0);
    if (process.platform === "linux") {
      expect(result.memory.peak.browserMb, "the browser's memory, measured").toBeGreaterThan(0);
      expect(result.memory.peak.browserProcesses).toBeGreaterThan(0);
      expect(["pss", "rss"]).toContain(result.memory.browserMeasure);
    }

    const pdf = await fetch(app.url + PDF_PROOF_PATH);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    const bytes = Buffer.from(await pdf.arrayBuffer());
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(countPdfPages(bytes)).toBe(2);
    expect(bytes.length).toBe(result.renders[result.renders.length - 1]!.bytes);
    // Shown, not run again.
    expect((await proofStatus()).runs).toBe(1);
  });
});

describe("the browser reaches the server's own origin and the font hosts, and nothing else", () => {
  let browser: Browser;
  let other: http.Server;
  let otherPort: number;
  let otherHits = 0;
  /** A plain origin of this file's own, standing for the server's: one blank page, and no policy at all. */
  let plain: http.Server;
  let plainUrl: string;

  beforeAll(async () => {
    // Another server on this machine, standing for "anywhere else": it must never hear from the browser.
    other = http.createServer((_req, res) => {
      otherHits++;
      res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
      res.end("elsewhere");
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
    otherPort = (other.address() as AddressInfo).port;
    plain = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>plain</title></head><body></body></html>\n',
      );
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", () => r()));
    plainUrl = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
    browser = await launchBrowser({ sandbox: false, timeoutMs: 30_000 });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((r) => other.close(() => r()));
    await new Promise<void>((r) => plain.close(() => r()));
  });

  /** Has the page fetch an address; says whether it was answered. */
  const reacher =
    (page: Page) =>
    (url: string): Promise<string> =>
      page.evaluate(
        (u) =>
          fetch(u).then(
            (r) => `answered ${r.status}`,
            () => "failed",
          ),
        url,
      );

  it("the guard alone, on a plain page with no policy: a request the page makes to any other address is aborted before it leaves", async () => {
    const seen: Array<[string, boolean]> = [];
    // The same function the PDF maker uses to make its context, given the plain origin as the one it may reach.
    const context = await openGuardedContext(browser, {
      origin: plainUrl,
      onRequest: (host, allowed) => seen.push([host, allowed]),
    });
    try {
      const page = await context.newPage();
      await page.goto(`${plainUrl}/`);
      const reach = reacher(page);
      expect(await reach(`${plainUrl}/`), "its own origin").toBe("answered 200");
      expect(await reach(`http://127.0.0.1:${otherPort}/`), "another port on this machine").toBe("failed");
      expect(await reach("https://example.com/"), "another site").toBe("failed");
      expect(otherHits, "requests that reached the other server").toBe(0);
      expect(seen).toContainEqual([`127.0.0.1:${otherPort}`, false]);
      expect(seen).toContainEqual(["example.com", false]);
      // Leaving the page for another address is blocked the same way.
      await expect(page.goto(`http://127.0.0.1:${otherPort}/`)).rejects.toThrow();
      expect(otherHits).toBe(0);
      console.log(
        `the guard alone, on a plain page: what it refused ${JSON.stringify(seen.filter(([, allowed]) => !allowed))} | heard at the other server ${otherHits}`,
      );
    } finally {
      await context.close();
    }
  });

  it("on the site's own page: the policy refuses the same fetches first (connect-src), and a navigation is stopped and recorded by the guard", async () => {
    const seen: Array<[string, boolean]> = [];
    const refusedByGuard = (): Array<[string, boolean]> => seen.filter(([, allowed]) => !allowed);
    const context = await openGuardedContext(browser, {
      origin: app.url,
      onRequest: (host, allowed) => seen.push([host, allowed]),
    });
    try {
      const page = await context.newPage();
      await page.goto(`${app.url}/`);
      // From here on, every refusal the page's own policy makes is kept, as the page's document hears it.
      await page.evaluate(() => {
        const w = window as unknown as { __refused?: Array<{ effective: string; blocked: string }> };
        w.__refused = [];
        document.addEventListener("securitypolicyviolation", (e) => {
          w.__refused!.push({ effective: e.effectiveDirective, blocked: e.blockedURI });
        });
      });
      const reach = reacher(page);
      const elsewhere = `http://127.0.0.1:${otherPort}/`;
      expect(await reach(`${app.url}/health`), "its own origin").toBe("answered 200");
      expect(await reach(elsewhere), "another port on this machine").toBe("failed");
      expect(await reach("https://example.com/"), "another site").toBe("failed");
      expect(otherHits, "requests that reached the other server").toBe(0);
      // The policy made each refusal: one violation for each fetch, each naming connect-src and the address.
      const violations = await page.evaluate(
        () =>
          (window as unknown as { __refused?: Array<{ effective: string; blocked: string }> }).__refused ??
          [],
      );
      const afterFetches = JSON.stringify(refusedByGuard());
      expect(violations.map((v) => v.effective)).toEqual(["connect-src", "connect-src"]);
      expect(violations[0]!.blocked.startsWith(`http://127.0.0.1:${otherPort}`)).toBe(true);
      expect(violations[1]!.blocked.startsWith("https://example.com")).toBe(true);

      // A navigation is not the policy's to refuse. The guard stops it, and its record says so.
      await expect(page.goto(elsewhere)).rejects.toThrow();
      expect(otherHits).toBe(0);
      expect(seen).toContainEqual([`127.0.0.1:${otherPort}`, false]);
      await expect(page.goto("https://example.com/")).rejects.toThrow();
      expect(seen).toContainEqual(["example.com", false]);
      console.log(
        `on the site's own page: violations ${JSON.stringify(violations)} | refused by the guard after the fetches ${afterFetches} | ` +
          `after the navigations ${JSON.stringify(refusedByGuard())} | heard at the other server ${otherHits}`,
      );
    } finally {
      await context.close();
    }
  });

  it("with no routing at all, a host name other than the font hosts still does not resolve", async () => {
    // A context without the request routing: only the browser's own resolver rule stands in the way here.
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      // By address the other server answers: nothing but the resolver rule separates the two requests below.
      const byAddress = await page.goto(`http://127.0.0.1:${otherPort}/`);
      expect(byAddress?.status()).toBe(200);
      expect(otherHits).toBe(1);
      await expect(page.goto(`http://localhost:${otherPort}/`)).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
      expect(otherHits, "by name it is never reached").toBe(1);
    } finally {
      await context.close();
    }
  });
});
