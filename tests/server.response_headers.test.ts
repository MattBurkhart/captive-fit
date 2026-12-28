// Response headers: every response the server's own code writes carries
// Referrer-Policy: no-referrer, X-Content-Type-Options: nosniff and exactly one Content-Security-Policy; the
// readiness page's policy allows its inline script by a hash the server computes from the bytes it serves.
//   - The reader that finds the page's inline script (server/response_headers.ts) is compared, on the real page
//     and on stand-in pages, with a real HTML parser (jsdom, development only), and refuses by name every page it
//     cannot read with certainty, among them a page holding an element whose contents it does not model.
//   - The page's policy holds exactly the directives written out here; its hash equals one this file computes for itself
//     from public/readiness.html, two ways; a different page file gives a different hash with no code change.
//   - Each kind of response from the real server, with stand-ins for the PDF maker, the mail and the proof's run,
//     has each of the three headers exactly once (read from the raw header lines, so a second header of the same
//     name cannot hide).
// No hash is typed here or anywhere in the code: the last test looks for one. No browser runs here; the real
// browser under the policy is tests-site/response_headers.site.test.ts. The real server is started once.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADDRESS_CHECK_PATH, createApp, startServer, type RunningApp } from "../server/index.ts";
import type { MailAdapter } from "../server/adapters/types.ts";
import { REPO_ROOT } from "../server/repo_root.ts";
import { PdfError, type PdfErrorCode, type PdfService, type RenderedPdf } from "../server/pdf_maker.ts";
import { PDF_PROOF_PATH, PROOF_MAX_RUNS, type MemoryPoint, type ProofResult } from "../server/pdf_proof.ts";
import {
  inlineScripts,
  NOT_MODELLED,
  PagePolicyError,
  pagePolicy,
  scriptHash,
  setBaseHeaders,
} from "../server/response_headers.ts";
import { SEND_PDF_PATH } from "../server/send_pdf.ts";
import { createStaticServer, PAGE_FILE } from "../server/static.ts";

const PAGE_BYTES = readFileSync(path.join(REPO_ROOT, "public", PAGE_FILE));
const PAGE_TEXT = PAGE_BYTES.toString("utf8");

// ---- what this file works out for itself ----

/** A sha256 in base64, of text as UTF-8 or of bytes: this file's own, not the server's. */
const ownHash = (of: string | Buffer): string =>
  createHash("sha256")
    .update(typeof of === "string" ? Buffer.from(of, "utf8") : of)
    .digest("base64");

/** The bytes between the page's `<script>` and `</script>`. */
function scriptBytes(page: Buffer): Buffer {
  const open = page.indexOf("<script>");
  const close = page.indexOf("</script>", open);
  return page.subarray(open + "<script>".length, close);
}

/** What this file reads of jsdom: enough to list a document's script elements. */
interface ParsedDocument {
  window: {
    document: {
      querySelectorAll(selector: string): ArrayLike<{
        hasAttribute(name: string): boolean;
        textContent: string | null;
      }>;
    };
    close(): void;
  };
}

/** The text of each script with no src, by a real HTML parser (jsdom's; no script is run, nothing is fetched). */
async function byParser(html: string): Promise<string[]> {
  const jsdom = "jsdom";
  const { JSDOM } = (await import(jsdom)) as { JSDOM: new (html: string) => ParsedDocument };
  const dom = new JSDOM(html);
  const found = Array.from(dom.window.document.querySelectorAll("script"))
    .filter((s) => !s.hasAttribute("src"))
    .map((s) => s.textContent ?? "");
  dom.window.close();
  return found;
}

/** The page's policy, written out in full, for the hashes given (base64, in order). */
const writtenPolicy = (hashes: string[]): string =>
  [
    "default-src 'none'",
    `script-src ${hashes.length ? hashes.map((h) => `'sha256-${h}'`).join(" ") : "'none'"}`,
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

const SHORT_POLICY = "default-src 'none'; frame-ancestors 'none'";

/** A stand-in page around some markup. */
const standIn = (body: string, head = ""): string =>
  `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>stand-in</title>\n${head}</head>\n<body>\n${body}\n</body>\n</html>\n`;

const refusalOf = (page: Buffer | string): string => {
  try {
    inlineScripts(typeof page === "string" ? Buffer.from(page, "utf8") : page);
  } catch (e) {
    if (e instanceof PagePolicyError) return e.code;
    throw e;
  }
  return "read without a refusal";
};

// ---- the reader ----

describe("the page's inline script, read as a browser's parser reads it", () => {
  it("the real page: one inline script, the text a real HTML parser finds, the bytes between its tags", async () => {
    const found = inlineScripts(PAGE_BYTES);
    expect(found.length).toBe(1);
    const parsed = await byParser(PAGE_TEXT);
    expect(parsed.length, "the parser finds one script too").toBe(1);
    expect(found[0] === parsed[0], "the reader's text is the parser's text").toBe(true);
    expect(Buffer.from(found[0]!, "utf8").equals(scriptBytes(PAGE_BYTES)), "and the file's bytes").toBe(true);
    console.info(`the page's inline script: ${Buffer.byteLength(found[0]!, "utf8")} bytes`);
  });

  /** Markup the reader models: each must be read exactly as the parser reads it, and as written here. */
  const MODELLED: Array<[string, string, string[]]> = [
    ["one script", standIn("<script>let a = 1;</script>"), ["let a = 1;"]],
    ["two scripts, in order", standIn("<script>a()</script><p>x</p><script>b()</script>"), ["a()", "b()"]],
    ["no script", standIn("<p>nothing runs here</p>"), []],
    [
      "a script written inside a comment is not a script",
      standIn("<!-- <script>no()</script> --><script>yes()</script>"),
      ["yes()"],
    ],
    [
      "script tags inside a style are the style's text",
      standIn("<p>x</p>", `<style>a::after{content:"</script><script>no()</script>"}</style>\n`),
      [],
    ],
    [
      "script tags inside a textarea and a title are text",
      standIn(
        "<textarea><script>no()</script></textarea><script>yes()</script>",
        "<title><script>no()</script></title>\n",
      ),
      ["yes()"],
    ],
    [
      "a quoted attribute may hold > and a script tag",
      standIn(`<div title="a > b <script>no()</script>" data-x='"> <script>'>x</div><script>yes()</script>`),
      ["yes()"],
    ],
    ["upper case, an attribute, a spaced end tag", standIn(`<SCRIPT TYPE="module">a()</ScRiPt >`), ["a()"]],
    [
      "an end tag of a longer name does not end the script",
      standIn(`<script>var s = "</scripty>"; b()</script>`),
      [`var s = "</scripty>"; b()`],
    ],
    [
      "a script tag written in a script's own text, with no comment, is text",
      standIn(`<script>var t = "<script>";</script>`),
      [`var t = "<script>";`],
    ],
    ["a self-closed script tag still opens a script", standIn("<script/>c()</script>"), ["c()"]],
    ["a self-closed svg, then a script", standIn(`<svg viewBox="0 0 1 1"/><script>d()</script>`), ["d()"]],
    [
      "an svg of plain shapes with a text-only desc, then a script",
      standIn(
        `<svg viewBox="0 0 9 9"><desc>a < b, and 2 > 1</desc><defs><clipPath id="c"><rect width="9" height="9"/></clipPath></defs><g clip-path="url(#c)"><path d="M0 0"/><svg><circle r="1"/></svg></g></svg><script>e()</script>`,
      ),
      ["e()"],
    ],
    ["an unquoted attribute that ends in a slash", standIn("<a href=/x/>t</a><script>f()</script>"), ["f()"]],
    [
      "characters outside ASCII",
      standIn(`<script>const s = "é ✓ 日本";</script>`),
      [`const s = "é ✓ 日本";`],
    ],
    [
      "a data block is a script element too (its hash allows nothing that runs)",
      standIn(`<script type="application/json">{"a":1}</script>`),
      [`{"a":1}`],
    ],
    ["a < that begins no tag is text", standIn("<p>1 < 2 and 3<4</p><script>g()</script>"), ["g()"]],
    ["an empty script", standIn("<script></script>"), [""]],
  ];

  it.each(MODELLED)("%s", async (_name, html, expected) => {
    expect(inlineScripts(Buffer.from(html, "utf8"))).toEqual(expected);
    expect(await byParser(html), "the parser agrees").toEqual(expected);
  });

  /** Pages the reader will not read: each is refused by this name. */
  const REFUSED: Array<[string, string | Buffer, string]> = [
    ["a script with a src", standIn(`<script src="/a.js"></script>`), "PAGE_SCRIPT_EXTERNAL"],
    [
      "a script with an upper-case, unquoted SRC",
      standIn("<script SRC=/a.js></script>"),
      "PAGE_SCRIPT_EXTERNAL",
    ],
    ["a script holding <!--", standIn("<script><!--\na()\n//--></script>"), "PAGE_SCRIPT_NOT_HASHABLE"],
    ["a script that never ends", standIn("<script>a()"), "PAGE_SCRIPT_NOT_HASHABLE"],
    ["a carriage return", standIn("<p>x</p>\r\n<script>a()</script>"), "PAGE_CONTROL_CHARACTER"],
    ["a NUL", standIn("<script>a('\0')</script>"), "PAGE_CONTROL_CHARACTER"],
    [
      "bytes that are not UTF-8",
      Buffer.concat([Buffer.from(standIn("<script>a()</script>"), "utf8"), Buffer.from([0xff, 0xfe])]),
      "PAGE_NOT_UTF8",
    ],
    ["an xmp", standIn("<xmp><script>a()</script></xmp>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["an iframe", standIn("<iframe></iframe><script>a()</script>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a noembed", standIn("<noembed>x</noembed>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a noframes", standIn("<noframes>x</noframes>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a noscript", standIn("<noscript><p>x</p></noscript>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a plaintext", standIn("<plaintext>x"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a template", standIn("<template><script>a()</script></template>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a math", standIn("<math><mi>x</mi></math>"), "PAGE_ELEMENT_NOT_MODELLED"],
    [
      "a frameset",
      "<!doctype html>\n<html><head></head><frameset></frameset></html>\n",
      "PAGE_ELEMENT_NOT_MODELLED",
    ],
    ["a script inside svg", standIn("<svg><script>a()</script></svg>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a style inside svg", standIn("<svg><style>a{}</style></svg>"), "PAGE_ELEMENT_NOT_MODELLED"],
    ["a title inside svg", standIn("<svg><title>t</title></svg>"), "PAGE_ELEMENT_NOT_MODELLED"],
    [
      "a foreignObject inside svg",
      standIn("<svg><foreignObject><div>x</div></foreignObject></svg>"),
      "PAGE_ELEMENT_NOT_MODELLED",
    ],
    ["an HTML element inside svg", standIn("<svg><div>x</div></svg>"), "PAGE_ELEMENT_NOT_MODELLED"],
    [
      "an element inside an svg desc",
      standIn("<svg><desc><b>x</b></desc></svg>"),
      "PAGE_ELEMENT_NOT_MODELLED",
    ],
    ["a CDATA section", standIn("<![CDATA[x]]><script>a()</script>"), "PAGE_MARKUP_NOT_MODELLED"],
    ["a <?…> form", `<?xml version="1.0"?>\n${standIn("<script>a()</script>")}`, "PAGE_MARKUP_NOT_MODELLED"],
    [
      "a doctype that is not <!doctype html>",
      `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "x">\n<html><head><title>t</title></head><body></body></html>\n`,
      "PAGE_MARKUP_NOT_MODELLED",
    ],
    ["a </ that begins no end tag", standIn("<p>x</ p><script>a()</script>"), "PAGE_MARKUP_NOT_MODELLED"],
    ["a comment that never ends", standIn("<!-- <script>a()</script>"), "PAGE_MARKUP_NOT_MODELLED"],
    [
      "a comment closed with --!>",
      standIn("<!-- a --!><script>a()</script><!-- b -->"),
      "PAGE_MARKUP_NOT_MODELLED",
    ],
    ["a comment closed at once", standIn("<!--><script>a()</script><!-- b -->"), "PAGE_MARKUP_NOT_MODELLED"],
    ["a tag that never ends", standIn(`<p title="never closed>x</p>`), "PAGE_MARKUP_NOT_MODELLED"],
    ["a style that never ends", standIn("<p>x</p>", "<style>a{}\n"), "PAGE_MARKUP_NOT_MODELLED"],
    ["an svg that never ends", standIn("<svg><g><path d='M0 0'/></g>"), "PAGE_MARKUP_NOT_MODELLED"],
  ];

  it.each(REFUSED)("refused by name: %s", (_name, page, code) => {
    expect(refusalOf(page)).toBe(code);
  });

  it("the elements refused for their contents are the nine listed here, and each is among the refusals above", () => {
    const nine = [
      "frameset",
      "iframe",
      "math",
      "noembed",
      "noframes",
      "noscript",
      "plaintext",
      "template",
      "xmp",
    ];
    expect([...NOT_MODELLED].sort()).toEqual(nine);
    for (const name of nine)
      expect(
        REFUSED.some(([what, , code]) => code === "PAGE_ELEMENT_NOT_MODELLED" && what.endsWith(` ${name}`)),
        name,
      ).toBe(true);
  });

  it("a refusal says where, and never repeats the page's text", () => {
    let message = "";
    try {
      inlineScripts(Buffer.from(standIn(`<p>x</p>\n<script src="/secret-name.js"></script>`), "utf8"));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(
      "the page's Content-Security-Policy cannot be made: a script with a src, which cannot be allowed by a hash (line 9)",
    );
    expect(message).not.toContain("secret-name");
  });
});

// ---- the policy ----

describe("the page's policy", () => {
  it("holds exactly the directives written here, with the hash this file computes for itself, two ways", async () => {
    const fromBytes = ownHash(scriptBytes(PAGE_BYTES));
    const fromParser = ownHash((await byParser(PAGE_TEXT))[0]!);
    expect(fromParser, "the parser's text and the file's bytes give one hash").toBe(fromBytes);
    const made = pagePolicy(PAGE_BYTES);
    expect(made.inlineScripts).toBe(1);
    expect(made.policy).toBe(writtenPolicy([fromBytes]));
    expect(made.policy.split("; ")).toEqual([
      "default-src 'none'",
      `script-src 'sha256-${fromBytes}'`,
      "style-src 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]);
    expect(scriptHash((await byParser(PAGE_TEXT))[0]!)).toBe(`sha256-${fromBytes}`);
    console.info(`the page's policy, as sent:\n${made.policy}`);
  });

  it("no inline script allows no script; several are allowed one hash each, in order; the same text twice, once", () => {
    const of = (body: string) => pagePolicy(Buffer.from(standIn(body), "utf8"));
    expect(of("<p>x</p>")).toEqual({ policy: writtenPolicy([]), inlineScripts: 0 });
    expect(of("<p>x</p>").policy.split("; ")[1]).toBe("script-src 'none'");
    expect(of("<script>a()</script><script>b()</script>")).toEqual({
      policy: writtenPolicy([ownHash("a()"), ownHash("b()")]),
      inlineScripts: 2,
    });
    expect(of("<script>a()</script><script>a()</script>")).toEqual({
      policy: writtenPolicy([ownHash("a()")]),
      inlineScripts: 2,
    });
  });

  it("a script is allowed by a hash and by nothing else: no 'unsafe-inline', 'unsafe-eval' or host for scripts", () => {
    const policies = [
      pagePolicy(PAGE_BYTES).policy,
      pagePolicy(Buffer.from(standIn("<script>a()</script><script>b()</script>"), "utf8")).policy,
      pagePolicy(Buffer.from(standIn("<p>x</p>"), "utf8")).policy,
    ];
    for (const policy of policies) {
      const directives = policy.split("; ");
      const script = directives.filter((d) => d.startsWith("script-src"));
      expect(script.length, "one script directive").toBe(1);
      const sources = script[0]!.split(" ").slice(1);
      expect(sources.length).toBeGreaterThan(0);
      for (const source of sources) expect(source).toMatch(/^'(?:none|sha256-[A-Za-z0-9+/]{43}=)'$/);
      // 'unsafe-inline' appears once in the whole policy, and it is the style directive's.
      expect(directives.filter((d) => d.includes("'unsafe-inline'"))).toEqual([
        "style-src 'unsafe-inline' https://fonts.googleapis.com",
      ]);
      expect(policy).not.toContain("unsafe-eval");
    }
  });
});

// ---- raw responses ----

interface Raw {
  status: number;
  /** Every header line, by lower-case name: two lines of one name are two entries. */
  headers: Record<string, string[]>;
  body: Buffer;
}

function raw(
  origin: string,
  target: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const u = new URL(origin);
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        method: opts.method ?? "GET",
        path: target,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const headers: Record<string, string[]> = {};
          for (let i = 0; i < res.rawHeaders.length; i += 2)
            (headers[res.rawHeaders[i]!.toLowerCase()] ??= []).push(res.rawHeaders[i + 1]!);
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** The three headers, each exactly once, with this policy. */
function expectHeaders(r: Raw, policy: string, what: string): void {
  expect(r.headers["content-security-policy"], `${what}: exactly one Content-Security-Policy`).toEqual([
    policy,
  ]);
  expect(r.headers["referrer-policy"], `${what}: Referrer-Policy`).toEqual(["no-referrer"]);
  expect(r.headers["x-content-type-options"], `${what}: X-Content-Type-Options`).toEqual(["nosniff"]);
  expect(r.headers["content-security-policy-report-only"], `${what}: no report-only policy`).toBeUndefined();
}

const codeOf = (r: Raw): string | undefined => {
  const parsed = JSON.parse(r.body.toString("utf8")) as { code?: string; error?: { code?: string } };
  return parsed.code ?? parsed.error?.code;
};

const OTHER_FILE = "other.js";

/** A temporary build: the page given (the real one by default) and one other file beside it. */
function tempBuild(page: Buffer = PAGE_BYTES): string {
  const dir = mkdtempSync(path.join(tmpdir(), "captive-fit-headers-"));
  if (page === PAGE_BYTES) copyFileSync(path.join(REPO_ROOT, "public", PAGE_FILE), path.join(dir, PAGE_FILE));
  else writeFileSync(path.join(dir, PAGE_FILE), page);
  writeFileSync(path.join(dir, OTHER_FILE), "console.log('other');\n");
  return dir;
}

// ---- the static server alone ----

describe("the static server alone, behind a bare listener", () => {
  const closers: Array<() => Promise<void>> = [];
  afterAll(async () => {
    while (closers.length) await closers.pop()!();
  });

  async function serve(page: Buffer): Promise<string> {
    const web = createStaticServer(tempBuild(page));
    const server = http.createServer((req, res) => {
      setBaseHeaders(res);
      web.handle(req, res, new URL(req.url ?? "/", "http://localhost").pathname);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("a different page file gives a different hash, with no code change", async () => {
    const first = await serve(Buffer.from(standIn("<script>first()</script>"), "utf8"));
    const second = await serve(Buffer.from(standIn("<script>second()</script>"), "utf8"));
    const none = await serve(Buffer.from(standIn("<p>no script</p>"), "utf8"));
    const a = await raw(first, "/");
    const b = await raw(second, "/any-path");
    const c = await raw(none, "/");
    expectHeaders(a, writtenPolicy([ownHash("first()")]), "the first page");
    expectHeaders(b, writtenPolicy([ownHash("second()")]), "the second page");
    expectHeaders(c, writtenPolicy([]), "a page with no script");
    expect(a.headers["content-security-policy"]![0]).not.toBe(b.headers["content-security-policy"]![0]);
    // Each page's own bytes, unchanged; and beside each page, the short policy on what is not the page.
    expect(a.body.toString("utf8")).toBe(standIn("<script>first()</script>"));
    expectHeaders(await raw(first, `/${OTHER_FILE}`), SHORT_POLICY, "a file beside the first page");
  });

  it("a page whose policy cannot be made refuses the start, by name", () => {
    const cases: Array<[string, string]> = [
      [standIn(`<script src="https://example.com/a.js"></script>`), "PAGE_SCRIPT_EXTERNAL"],
      [standIn("<noscript><p>x</p></noscript><script>a()</script>"), "PAGE_ELEMENT_NOT_MODELLED"],
      [standIn("<script><!-- a() --></script>"), "PAGE_SCRIPT_NOT_HASHABLE"],
    ];
    for (const [page, code] of cases) {
      const dir = tempBuild(Buffer.from(page, "utf8"));
      let alone: unknown;
      try {
        createStaticServer(dir);
      } catch (e) {
        alone = e;
      }
      expect(alone, code).toBeInstanceOf(PagePolicyError);
      expect((alone as PagePolicyError).code).toBe(code);
      // The whole server: refused before the listener exists.
      let whole: unknown;
      try {
        createApp({ env: { NODE_ENV: "production", ADAPTERS: "none" }, port: 0, webDir: dir });
      } catch (e) {
        whole = e;
      }
      expect(whole, `${code}, the whole server`).toBeInstanceOf(PagePolicyError);
      expect((whole as Error).message).toMatch(/^the page's Content-Security-Policy cannot be made: /);
    }
  });
});

// ---- the real server, once ----

const POINT: MemoryPoint = {
  containerMb: 300,
  containerAnonMb: 250,
  serverMb: 110,
  browserMb: 180,
  browserProcesses: 5,
};

const proofResult = (ok: boolean): ProofResult => ({
  ok,
  failure: ok ? null : { code: "PDF_NOT_TWO_PAGES", message: "stand-in" },
  startedAt: "2026-11-17T00:00:00.000Z",
  totalMs: 9000,
  host: { platform: "linux", arch: "x64", node: "v22.22.2", os: null, uid: 0 },
  browser: { version: "1.2.3", launchMs: 700, sandbox: "off" },
  glyphs: null,
  renders: [{ ms: 1000, pages: 2, bytes: 60_000 }],
  fonts: { loaded: [], notLoaded: [] },
  requests: { allowed: {}, blocked: {} },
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
});

const FAKE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n",
);

describe("every kind of response from the real server", () => {
  let app: RunningApp;
  let pagePolicyExpected: string;

  /** The proof's run, ended by hand. */
  type Made = { result: ProofResult; pdf: Buffer | null };
  let endRun: ((made: Made) => void) | null = null;
  const finishRun = async (made: Made): Promise<void> => {
    endRun!(made);
    endRun = null;
    await new Promise((r) => setTimeout(r, 10));
  };

  /** The PDF maker and the mail, answering as each test says. */
  const pdf: { fail: PdfErrorCode | null } = { fail: null };
  const mail: { outcome: "sent" | "not configured" | "throws" } = { outcome: "sent" };

  beforeAll(async () => {
    pagePolicyExpected = writtenPolicy([ownHash(scriptBytes(PAGE_BYTES))]);
    const pdfService: PdfService = {
      async make(): Promise<RenderedPdf> {
        if (pdf.fail) throw new PdfError(pdf.fail, `stand-in ${pdf.fail}`);
        return { pdf: FAKE_PDF, pages: 2, fonts: { loaded: [], notLoaded: [] }, sheetCharacters: 3000 };
      },
      status: () => ({
        browser: "closed",
        inFlight: 0,
        launches: 0,
        glyphsMissing: null,
        glyphCrossCheck: null,
      }),
      stop: () => undefined,
      halt: async () => undefined,
      close: async () => undefined,
    };
    const mailAdapter: MailAdapter = {
      seam: "mail",
      name: "recording",
      kind: "host",
      reports: "ready",
      async sendReport() {
        if (mail.outcome === "throws") throw new Error("the mail adapter itself failed");
        return mail.outcome === "sent"
          ? { ok: true }
          : { ok: false, reason: "not configured", status: null, name: null };
      },
    };
    app = await startServer({
      port: 0,
      webDir: tempBuild(),
      env: {
        NODE_ENV: "staging",
        ADAPTERS: "none",
        PDF_PROOF: "on",
        SEND_PDF: "on",
      },
      adapters: { mail: mailAdapter },
      pdfService,
      pdfProofRun: () =>
        new Promise<Made>((resolve) => {
          endRun = resolve;
        }),
      sendLog: () => undefined,
    });
  });

  afterAll(async () => {
    if (endRun) await finishRun({ result: proofResult(false), pdf: null });
    await app?.close();
  });

  it("the server reports the page's policy and its one inline script", () => {
    expect(app.page).toEqual({ policy: pagePolicyExpected, inlineScripts: 1 });
  });

  it("the page, at every route that answers with it: the page's policy, once, and the page's exact bytes", async () => {
    for (const route of ["/", "/any-path", "/any-path?with=a-query", "/a/deeper/path", "/readiness.html"]) {
      const r = await raw(app.url, route);
      expect(r.status, route).toBe(200);
      expectHeaders(r, pagePolicyExpected, route);
      expect(r.body.equals(PAGE_BYTES), `${route} is the page's exact bytes`).toBe(true);
      expect(r.headers["content-type"], route).toEqual(["text/html; charset=utf-8"]);
      expect(r.headers["cache-control"], route).toEqual(["no-cache"]);
    }
    const head = await raw(app.url, "/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expectHeaders(head, pagePolicyExpected, "HEAD /");
    expect(head.body.length).toBe(0);
    expect(head.headers["content-length"]).toEqual([String(PAGE_BYTES.length)]);
  });

  it("every other static answer: the short policy", async () => {
    const other = await raw(app.url, `/${OTHER_FILE}`);
    expect(other.status).toBe(200);
    expectHeaders(other, SHORT_POLICY, "a file beside the page");
    expect(other.body.toString("utf8")).toBe("console.log('other');\n");
    expect(other.headers["cache-control"]).toEqual(["public, max-age=3600"]);
    for (const route of ["/missing.js", "/index.html"]) {
      const missing = await raw(app.url, route);
      expect(missing.status, route).toBe(404);
      expectHeaders(missing, SHORT_POLICY, `a missing file (${route})`);
      expect(missing.body.toString("utf8"), route).toBe("not found");
    }
    const badPath = await raw(app.url, "/%E0%A4%A");
    expect(badPath.status).toBe(400);
    expectHeaders(badPath, SHORT_POLICY, "a path that cannot be decoded");
    expect(badPath.body.toString("utf8")).toBe("bad path");
  });

  it("/health, /address-check, the API's 404s and a request target that is no path", async () => {
    const health = await raw(app.url, "/health");
    expect(health.status).toBe(200);
    expectHeaders(health, SHORT_POLICY, "/health");
    expect((JSON.parse(health.body.toString("utf8")) as { ok: boolean }).ok).toBe(true);
    const address = await raw(app.url, `${ADDRESS_CHECK_PATH}?probe=198.51.100.99`);
    expect(address.status).toBe(200);
    expectHeaders(address, SHORT_POLICY, "/address-check");
    expect(address.headers["cache-control"]).toEqual(["no-store"]);

    const notPage = await raw(app.url, "/any-path", { method: "POST", body: "{}" });
    expect(notPage.status).toBe(404);
    expect(codeOf(notPage)).toBe("NOT_FOUND");
    expectHeaders(notPage, SHORT_POLICY, "POST on a page path");

    const badTarget = await raw(app.url, "//");
    expect(badTarget.status).toBe(400);
    expect(codeOf(badTarget)).toBe("BAD_REQUEST_TARGET");
    expectHeaders(badTarget, SHORT_POLICY, "a request target that is no path");
  });

  it("POST /send-pdf: a send, and a refusal of each kind", async () => {
    const json = { "content-type": "application/json" };
    const body = (to: string): string =>
      JSON.stringify({
        to,
        contact: "captivefit@realtech.one",
        scenario: {
          id: "smabc123",
          savedAt: "2026-11-16T20:00:00.000Z",
          name: "Jordan Lee",
          company: "Lone Star Fuel",
          home: "TX",
          prem: 1000,
          comfort: 2500,
          upkeep: 75,
          paid: { GL: 60, WC: 50, Property: 75 },
          seq: ["typical", "typical", "bad", "typical", "typical"],
        },
      });
    const post = (payload: string, headers: Record<string, string> = json): Promise<Raw> =>
      raw(app.url, SEND_PDF_PATH, { method: "POST", headers, body: payload });

    const sent = await post(body("one@example.com"));
    expect(sent.status, sent.body.toString("utf8")).toBe(200);
    expectHeaders(sent, SHORT_POLICY, "a send");
    expect(sent.headers["cache-control"]).toEqual(["no-store"]);

    const wrongType = await post("to=x", { "content-type": "text/plain" });
    expect([wrongType.status, codeOf(wrongType)]).toEqual([415, "UNSUPPORTED_CONTENT_TYPE"]);
    expectHeaders(wrongType, SHORT_POLICY, "415");

    const notJson = await post("{not json");
    expect([notJson.status, codeOf(notJson)]).toEqual([400, "INVALID_JSON"]);
    expectHeaders(notJson, SHORT_POLICY, "400");

    pdf.fail = "PDF_NO_SHEETS";
    const noSheets = await post(body("two@example.com"));
    pdf.fail = null;
    expect([noSheets.status, codeOf(noSheets)]).toEqual([422, "PDF_NO_SHEETS"]);
    expectHeaders(noSheets, SHORT_POLICY, "422");

    mail.outcome = "not configured";
    const disabled = await post(body("three@example.com"));
    expect([disabled.status, codeOf(disabled)]).toEqual([503, "SEND_DISABLED"]);
    expectHeaders(disabled, SHORT_POLICY, "503");

    // The mail adapter itself throws: the server's own last answer, 500 INTERNAL.
    mail.outcome = "throws";
    const internal = await post(body("four@example.com"));
    mail.outcome = "sent";
    expect([internal.status, codeOf(internal)]).toEqual([500, "INTERNAL"]);
    expectHeaders(internal, SHORT_POLICY, "500");
  });

  it("the proof's answers: running, the PDF, a failed run and the run limit", async () => {
    const running = await raw(app.url, PDF_PROOF_PATH);
    expect(running.status).toBe(202);
    expectHeaders(running, SHORT_POLICY, "the proof, running");
    await finishRun({ result: proofResult(true), pdf: FAKE_PDF });

    const made = await raw(app.url, PDF_PROOF_PATH);
    expect(made.status).toBe(200);
    expect(made.headers["content-type"]).toEqual(["application/pdf"]);
    expect(made.headers["content-disposition"]).toEqual(['inline; filename="pdf-proof.pdf"']);
    // The short policy, as written, on a PDF body too.
    expectHeaders(made, SHORT_POLICY, "the proof's PDF");
    expect(made.body.equals(FAKE_PDF)).toBe(true);

    expect((await raw(app.url, `${PDF_PROOF_PATH}?again=1`)).status).toBe(202);
    await finishRun({ result: proofResult(false), pdf: null });
    const failed = await raw(app.url, PDF_PROOF_PATH);
    expect([failed.status, codeOf(failed)]).toEqual([500, "PDF_NOT_TWO_PAGES"]);
    expectHeaders(failed, SHORT_POLICY, "the proof, failed");

    for (let run = 3; run <= PROOF_MAX_RUNS; run++) {
      expect((await raw(app.url, `${PDF_PROOF_PATH}?again=1`)).status, `run ${run}`).toBe(202);
      await finishRun({ result: proofResult(false), pdf: null });
    }
    const limit = await raw(app.url, `${PDF_PROOF_PATH}?again=1`);
    expect([limit.status, codeOf(limit)]).toEqual([429, "PDF_PROOF_RUN_LIMIT"]);
    expectHeaders(limit, SHORT_POLICY, "the proof's run limit");
  });
});

// ---- no hash is typed ----

describe("no hash is typed", () => {
  it("no file of the server, the tests, the scripts or the settings holds a sha256 source expression", () => {
    const typed = /sha256-[A-Za-z0-9+/]{43}=/;
    const holders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true })) {
        const rel = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(rel);
        else if (
          /\.(?:ts|tsx|js|mjs|cjs|json|yml)$/.test(entry.name) &&
          typed.test(readFileSync(path.join(REPO_ROOT, rel), "utf8"))
        )
          holders.push(rel);
      }
    };
    for (const dir of ["server", "tests", "tests-site", "scripts", "prototype-tests", ".github"]) walk(dir);
    for (const file of [
      ".env.example",
      "railpack.json",
      "package.json",
      "vitest.config.ts",
      "vitest.site.config.ts",
    ])
      if (typed.test(readFileSync(path.join(REPO_ROOT, file), "utf8"))) holders.push(file);
    expect(holders).toEqual([]);
  });
});
