// The PDF proof: the PDF_PROOF setting, what its browser may request, the page count of a PDF, and the proof's
// on-request behaviour: nothing runs at start-up, the first GET /pdf-proof.pdf starts one run,
// GET /health shows the result and never starts anything, a run is never started twice at a time and at most once
// per process unless asked again. No browser runs here: one run is a stand-in the test finishes by hand. The real
// run is in tests-site/pdf_proof.site.test.ts, against the built site.
// The run-once behaviour is tested on the proof itself behind a bare listener; the real server is started three
// times only (off, on, and on again as a new process).
// PDF_PROOF=on is accepted on staging only: production refuses to start with it, by name.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp, startServer, type RunningApp } from "../server/index.ts";
import { ConfigError, readServerConfig } from "../server/config.ts";
import { REPO_ROOT } from "../server/repo_root.ts";
import { PAGE_FILE } from "../server/static.ts";
import {
  countPdfPages,
  FONT_HOSTS,
  HOST_RESOLVER_RULES,
  hostOf,
  requestAllowed,
} from "../server/pdf_maker.ts";
import {
  createPdfProof,
  PDF_PROOF_PATH,
  PROOF_CONTACT,
  PROOF_MAX_RUNS,
  PROOF_SCENARIO,
  proofLogLine,
  type MemoryPoint,
  type PdfProof,
  type PdfProofStatus,
  type ProofResult,
} from "../server/pdf_proof.ts";

function tempBuild(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "captive-fit-proof-"));
  copyFileSync(path.join(REPO_ROOT, "public", PAGE_FILE), path.join(dir, PAGE_FILE));
  return dir;
}

const POINT: MemoryPoint = {
  containerMb: 300,
  containerAnonMb: 250,
  serverMb: 110,
  browserMb: 180,
  browserProcesses: 5,
};

function fakeResult(over: Partial<ProofResult> = {}): ProofResult {
  return {
    ok: true,
    failure: null,
    startedAt: "2026-11-12T00:00:00.000Z",
    totalMs: 9000,
    host: { platform: "linux", arch: "x64", node: "v22.22.2", os: "Debian GNU/Linux 13 (trixie)", uid: 0 },
    browser: {
      version: "1.2.3",
      launchMs: 700,
      sandbox: "off",
    },
    glyphs: {
      characters: { "U+2713": "has a glyph", "U+2715": "has a glyph" },
      crossCheck: "agree",
      references: ["U+FFFF", "U+FFFE"],
      checked: ["U+2713", "U+2715"],
      missing: [],
    },
    renders: [1, 2, 3, 4, 5].map((n) => ({ ms: 1000 + n, pages: 2, bytes: 60_000 })),
    fonts: { loaded: ["A"], notLoaded: [] },
    requests: { allowed: { "127.0.0.1:1": 5 }, blocked: {} },
    memory: {
      unit: "MB",
      limitMb: 1024,
      containerLifetimePeakMb: 320,
      browserMeasure: "pss",
      atRest: POINT,
      browserIdle: POINT,
      peak: POINT,
      afterClose: POINT,
      notes: [],
    },
    ...over,
  };
}

const FAKE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n",
);

type Made = { result: ProofResult; pdf: Buffer | null };

/** A stand-in for one run: the test decides when it ends, and how. */
function standInRun() {
  const calls: string[] = [];
  let settle: { resolve: (made: Made) => void; reject: (e: Error) => void } | null = null;
  const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 10));
  return {
    calls,
    run(origin: string) {
      calls.push(origin);
      return new Promise<Made>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    async end(made: Made) {
      settle!.resolve(made);
      settle = null;
      await settled();
    },
    async fail(e: Error) {
      settle!.reject(e);
      settle = null;
      await settled();
    },
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** The proof alone behind a bare listener: every GET is answered by it, as the server answers its address. */
async function bareProof(run: ReturnType<typeof standInRun>) {
  const logged: string[] = [];
  const origin = "http://127.0.0.1:1";
  const proof: PdfProof = createPdfProof({
    origin: () => origin,
    run: (o) => run.run(o),
    log: (line) => logged.push(line),
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    proof.answer(res, url.searchParams.get("again") === "1");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${PDF_PROOF_PATH}`;
  return { proof, logged, origin, url };
}

async function start(env: Record<string, string>, run: ReturnType<typeof standInRun>): Promise<RunningApp> {
  const app = await startServer({
    port: 0,
    webDir: tempBuild(),
    env: { NODE_ENV: "staging", ADAPTERS: "none", ...env },
    pdfProofRun: (origin) => run.run(origin),
  });
  closers.push(() => app.close());
  return app;
}

const proofAt = async (a: RunningApp): Promise<PdfProofStatus | undefined> =>
  ((await (await fetch(`${a.url}/health`)).json()) as { pdfProof?: PdfProofStatus }).pdfProof;

const NOT_RUN: PdfProofStatus = { state: "not run", runs: 0, path: PDF_PROOF_PATH, result: null };

const REFUSED_OUTSIDE_STAGING = (environment: string): string =>
  'PDF_PROOF must be "off" outside staging: the proof runs on staging only, never in production and not in a ' +
  `local environment (got "on" in ${environment})`;

describe("the PDF_PROOF setting", () => {
  it("is off by default in every environment, and on only when set, on staging", () => {
    for (const NODE_ENV of ["", "test", "staging", "production"]) {
      expect(readServerConfig({ NODE_ENV }).pdfProof, NODE_ENV).toBe(false);
      expect(readServerConfig({ NODE_ENV, PDF_PROOF: "off" }).pdfProof, NODE_ENV).toBe(false);
    }
    expect(readServerConfig({ NODE_ENV: "staging", PDF_PROOF: "on" }).pdfProof).toBe(true);
  });

  it("on is refused in production, by name, before anything is started", () => {
    expect(() => readServerConfig({ NODE_ENV: "production", PDF_PROOF: "on" })).toThrow(
      REFUSED_OUTSIDE_STAGING("production"),
    );
    let caught: unknown;
    try {
      createApp({
        env: { NODE_ENV: "production", ADAPTERS: "none", PDF_PROOF: "on" },
        port: 0,
        webDir: tempBuild(),
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).variable).toBe("PDF_PROOF");
    expect((caught as ConfigError).message).toBe(REFUSED_OUTSIDE_STAGING("production"));
  });

  it("production with PDF_PROOF=on fails at start-up with a plain message (the real start command)", () => {
    const run = spawnSync(process.execPath, ["server/index.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: "production", ADAPTERS: "none", PORT: "0", PDF_PROOF: "on" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr.trim()).toBe(`refused to start: ${REFUSED_OUTSIDE_STAGING("production")}`);
    expect(run.stdout).toBe("");
  });

  it("an invalid value anywhere, and on anywhere but staging, are refused by name", () => {
    expect(() => readServerConfig({ PDF_PROOF: "on" })).toThrow(REFUSED_OUTSIDE_STAGING("local"));
    expect(() => readServerConfig({ NODE_ENV: "test", PDF_PROOF: "on" })).toThrow(
      REFUSED_OUTSIDE_STAGING("test"),
    );
    for (const env of [
      { NODE_ENV: "staging", PDF_PROOF: "yes" },
      { NODE_ENV: "production", PDF_PROOF: "yes" },
      { PDF_PROOF: "on" },
      { NODE_ENV: "test", PDF_PROOF: "on" },
      { NODE_ENV: "production", PDF_PROOF: "on" },
    ]) {
      let caught: unknown;
      try {
        readServerConfig(env);
      } catch (e) {
        caught = e;
      }
      expect(caught, JSON.stringify(env)).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).variable).toBe("PDF_PROOF");
      expect((caught as ConfigError).message).toContain("PDF_PROOF must be");
      expect((caught as ConfigError).message).toContain(`"${env.PDF_PROOF}"`);
    }
  });
});

describe("what the proof's browser may request", () => {
  const OWN = "http://127.0.0.1:8787";

  it("the server's own origin and the two font hosts over https; nothing else", () => {
    const allowed = [
      `${OWN}/`,
      `${OWN}/health`,
      "https://fonts.googleapis.com/css2?family=X",
      "https://fonts.gstatic.com/s/x/v1/x.woff2",
      "data:image/png;base64,AAAA",
      "about:blank",
    ];
    const refused = [
      "http://127.0.0.1:8788/",
      "http://localhost:8787/",
      "https://127.0.0.1:8787/",
      "http://fonts.googleapis.com/css2?family=X",
      "https://fonts.googleapis.com:8443/css2",
      "https://fonts.googleapis.com.example.com/css2",
      "https://example.com/",
      "https://api.resend.com/emails",
      "file:///etc/passwd",
      "ws://127.0.0.1:8787/",
      "not a url",
    ];
    for (const url of allowed) expect(requestAllowed(url, OWN), url).toBe(true);
    for (const url of refused) expect(requestAllowed(url, OWN), url).toBe(false);
    expect([...FONT_HOSTS].sort()).toEqual(["fonts.googleapis.com", "fonts.gstatic.com"]);
  });

  it("the browser's resolver is told no other host exists", () => {
    expect(HOST_RESOLVER_RULES).toBe(
      "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com",
    );
  });

  it("a request is counted by its host, never its whole address", () => {
    expect(hostOf("https://fonts.gstatic.com/s/x/v1/x.woff2?secret=1")).toBe("fonts.gstatic.com");
    expect(hostOf(`${OWN}/health`)).toBe("127.0.0.1:8787");
    expect(hostOf("not a url")).toBe("(unreadable)");
  });
});

describe("counting a PDF's pages", () => {
  it("counts page objects, not the page tree", () => {
    const pdf = (pages: number): Buffer =>
      Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Type /Pages /Count ${pages} >>\nendobj\n` +
          Array.from(
            { length: pages },
            (_, i) => `${i + 2} 0 obj\n<</Type/Page/Parent 1 0 R>>\nendobj\n`,
          ).join(""),
      );
    expect(countPdfPages(pdf(2))).toBe(2);
    expect(countPdfPages(pdf(1))).toBe(1);
    expect(countPdfPages(pdf(3))).toBe(3);
    expect(countPdfPages(Buffer.from("not a pdf"))).toBe(0);
    expect(countPdfPages(FAKE_PDF)).toBe(2);
  });
});

describe("the proof runs when it is asked for: once, and never two at a time", () => {
  it("it starts as not run, and reading its status starts nothing", async () => {
    const run = standInRun();
    const { proof } = await bareProof(run);
    for (let i = 0; i < 3; i++) expect(proof.status()).toEqual(NOT_RUN);
    expect(run.calls).toEqual([]);
  });

  it("the first request starts one run and answers at once; a second starts nothing; the PDF is then shown", async () => {
    const run = standInRun();
    const { proof, logged, origin, url } = await bareProof(run);
    const first = await fetch(url);
    expect(first.status).toBe(202);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.text()).toContain("/health");
    expect(run.calls).toEqual([origin]);
    expect(proof.status()).toMatchObject({ state: "running", runs: 1, result: null });

    // Never two at a time: neither a reload nor "again" starts a second run while one is running.
    expect((await fetch(url)).status).toBe(202);
    expect((await fetch(`${url}?again=1`)).status).toBe(202);
    expect(proof.start(true)).toBe("running");
    expect(run.calls.length).toBe(1);

    await run.end({ result: fakeResult(), pdf: FAKE_PDF });
    const done = proof.status();
    expect(done).toMatchObject({ state: "done", runs: 1 });
    expect(done.result?.ok).toBe(true);
    expect(done.result?.renders.length).toBe(5);
    expect(logged).toEqual([proofLogLine(fakeResult())]);

    // Once per process: the address now shows the PDF and runs nothing.
    for (let i = 0; i < 2; i++) {
      const r = await fetch(url);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/pdf");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(Buffer.from(await r.arrayBuffer()).equals(FAKE_PDF)).toBe(true);
    }
    expect(run.calls.length).toBe(1);
  });

  it("asked again, it runs again, one at a time, and no more than the limit per process", async () => {
    const run = standInRun();
    const { url } = await bareProof(run);
    for (let n = 1; n <= PROOF_MAX_RUNS; n++) {
      const r = await fetch(`${url}?again=1`);
      expect(r.status, `run ${n}`).toBe(202);
      expect(run.calls.length).toBe(n);
      await run.end({ result: fakeResult(), pdf: FAKE_PDF });
    }
    const over = await fetch(`${url}?again=1`);
    expect(over.status).toBe(429);
    expect(((await over.json()) as { error: { code: string } }).error.code).toBe("PDF_PROOF_RUN_LIMIT");
    expect(run.calls.length).toBe(PROOF_MAX_RUNS);
    // The last PDF is still there without "again".
    expect((await fetch(url)).status).toBe(200);
  });

  it("a run that fails shows its failure by name, and no PDF", async () => {
    const run = standInRun();
    const { proof, logged, url } = await bareProof(run);
    await fetch(url);
    const failure = { code: "BROWSER_LAUNCH_FAILED", message: "the browser is missing a library" };
    // Even if a failed run handed back a PDF, it is not shown.
    await run.end({ result: fakeResult({ ok: false, failure, renders: [] }), pdf: FAKE_PDF });
    expect(proof.status()).toMatchObject({ state: "done", runs: 1, result: { ok: false, failure } });
    const r = await fetch(url);
    expect(r.status).toBe(500);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("BROWSER_LAUNCH_FAILED");
    expect(logged).toEqual(["pdf proof: FAILED (BROWSER_LAUNCH_FAILED) after 9000 ms; see /health"]);
    expect(run.calls.length).toBe(1);
  });

  it("a run that throws does not stop anything: it is done, with no result and no PDF", async () => {
    const run = standInRun();
    const { proof, url } = await bareProof(run);
    await fetch(url);
    await run.fail(new Error("boom"));
    expect(proof.status()).toEqual({ state: "done", runs: 1, path: PDF_PROOF_PATH, result: null });
    const r = await fetch(url);
    expect(r.status).toBe(500);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("PROOF_FAILED");
    // Asked again, it can run again.
    expect((await fetch(`${url}?again=1`)).status).toBe(202);
    expect(run.calls.length).toBe(2);
    await run.end({ result: fakeResult(), pdf: FAKE_PDF });
  });
});

describe("the server with PDF_PROOF off (the default)", () => {
  it("the address is not there, and /health says nothing of a proof", async () => {
    const run = standInRun();
    const a = await start({}, run);
    expect((await fetch(a.url + PDF_PROOF_PATH)).status).toBe(404);
    expect(await proofAt(a)).toBeUndefined();
    expect(a.pdfProof).toBeNull();
    expect(run.calls).toEqual([]);
  });
});

describe("the server with PDF_PROOF on", () => {
  it("nothing runs at start-up; only a GET of the address starts it; /health shows the result; a new process is not run", async () => {
    const run = standInRun();
    const a = await start({ PDF_PROOF: "on" }, run);

    // Nothing at start-up, and nothing from /health or the page.
    for (let i = 0; i < 3; i++) expect(await proofAt(a)).toEqual(NOT_RUN);
    await fetch(`${a.url}/`);
    expect((await fetch(a.url + PDF_PROOF_PATH, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(a.url + PDF_PROOF_PATH, { method: "HEAD" })).status).toBe(404);
    expect(run.calls).toEqual([]);

    // The first GET starts one run against the server's own origin.
    expect((await fetch(a.url + PDF_PROOF_PATH)).status).toBe(202);
    expect(run.calls).toEqual([a.url]);
    expect((await proofAt(a))?.state).toBe("running");
    expect((await fetch(a.url + PDF_PROOF_PATH)).status).toBe(202);
    expect((await fetch(`${a.url}${PDF_PROOF_PATH}?again=1`)).status).toBe(202);
    expect(run.calls.length).toBe(1);

    await run.end({ result: fakeResult(), pdf: FAKE_PDF });
    const done = await proofAt(a);
    expect(done).toMatchObject({ state: "done", runs: 1 });
    expect(done?.result).toMatchObject({ ok: true, failure: null });
    const pdf = await fetch(a.url + PDF_PROOF_PATH);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await pdf.arrayBuffer()).equals(FAKE_PDF)).toBe(true);
    expect(run.calls.length).toBe(1);

    // The process ends (as when the host kills it for memory) and a new one starts: nothing is kept, nothing runs.
    await closers.pop()!();
    const again = standInRun();
    const b = await start({ PDF_PROOF: "on" }, again);
    expect(await proofAt(b)).toEqual(NOT_RUN);
    expect(again.calls).toEqual([]);
  });
});

describe("the proof's log line", () => {
  it("carries measurements only: no contact and none of the scenario's figures", () => {
    const line = proofLogLine(fakeResult());
    expect(line).toBe(
      "pdf proof: ok, 5 PDFs of 2 pages, launch 700 ms, slowest PDF 1005 ms, sandbox off, " +
        "check marks have glyphs (cross-check agree), container peak 300 MB of 1024 MB, browser peak 180 MB, " +
        "server 110 MB",
    );
    expect(line).not.toContain(PROOF_CONTACT);
    expect(line).not.toContain(String(PROOF_SCENARIO.comfort));
    const failed = proofLogLine(
      fakeResult({
        ok: false,
        failure: { code: "PDF_NOT_TWO_PAGES", message: "the PDF has 3 page(s), not two" },
      }),
    );
    expect(failed).toBe("pdf proof: FAILED (PDF_NOT_TWO_PAGES) after 9000 ms; see /health");
  });
});
