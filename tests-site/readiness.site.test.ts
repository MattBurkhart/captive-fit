// The built site as a visitor meets it. The real server (server/index.ts) is started on
// dist/web outside a local environment (staging settings, no mail adapter) and a headless browser opens it:
//   - the built page is the recorded file, byte for byte;
//   - the page loads at / with no script error, blank and with figures entered;
//   - a path with no file extension answers with the page;
//   - the six scripts that came with the page (prototype-tests/, byte for byte) pass
//     against the site's main address (phone_print_test.js fetches the page from it once; email_test.js takes the
//     built page as a file and serves it itself beside a stand-in /send-pdf of its own: what the page asks and says.
//     The real route is tests-site/send_pdf.site.test.ts). The scripts print their results and never exit
//     non-zero, so this file reads what they print: every check ok, no script error, and (pdf_fit.js)
//     0 px or more of spare space on both PDF pages for every set of figures. What each script
//     printed is logged in full.
// Run `npm run build` first. The page loads its typefaces from Google Fonts, so a run needs the network.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Browser, Page } from "playwright-core";
import { startServer, WEB_DIR, type RunningApp } from "../server/index.ts";
import { REPO_ROOT } from "../server/repo_root.ts";
import { CACHE_NONE, PAGE_FILE } from "../server/static.ts";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= "0";

const BUILT_PAGE = path.join(WEB_DIR, PAGE_FILE);
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** The page's recorded sha256 (readiness.sha256, shasum -c form). */
function recordedPageSha256(): string {
  const line = readFileSync(path.join(REPO_ROOT, "readiness.sha256"), "utf8")
    .split("\n")
    .find((l) => l.endsWith(`  public/${PAGE_FILE}`));
  if (!line) throw new Error(`readiness.sha256 has no line for public/${PAGE_FILE}`);
  return line.slice(0, 64);
}

let app: RunningApp;
let browser: Browser;
/** The scripts write their screenshots to the working directory: a temporary one, outside the repository. */
let workDir: string;

beforeAll(async () => {
  if (!existsSync(BUILT_PAGE)) throw new Error(`${BUILT_PAGE} is missing: run npm run build first`);
  app = await startServer({
    port: 0,
    env: { NODE_ENV: "staging", ADAPTERS: "none" },
  });
  const { chromium } = await import("playwright-core");
  browser = await chromium.launch({ headless: true });
  workDir = mkdtempSync(path.join(tmpdir(), "captive-fit-site-"));
});

afterAll(async () => {
  await browser?.close();
  await app?.close();
});

interface ScriptRun {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs one prototype script, unchanged, against the site's main address. */
function runScript(name: string): Promise<ScriptRun> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(REPO_ROOT, "prototype-tests", name)],
      {
        cwd: workDir,
        env: {
          ...process.env,
          PAGE_URL: `${app.url}/`,
          // email_test.js reads the page as a file and writes the PDF it prints: the built page, and a file of
          // its own in the temporary working directory.
          PAGE_FILE: BUILT_PAGE,
          PDF_OUT: path.join(workDir, "server_made.pdf"),
          PLAYWRIGHT: path.join(REPO_ROOT, "node_modules", "playwright-core"),
          PLAYWRIGHT_BROWSERS_PATH: "0",
        },
        timeout: 240_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        resolve({ exitCode, stdout, stderr });
      },
    );
  });
}

function logRun(name: string, run: ScriptRun): void {
  console.log(`---- prototype-tests/${name} (exit ${run.exitCode}) ----\n${run.stdout}${run.stderr}`);
}

async function openPage(route: string): Promise<{ page: Page; errors: string[]; close(): Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(app.url + route);
  await page.waitForSelector("#in-prem", { state: "attached" });
  return { page, errors, close: () => context.close() };
}

const text = (page: Page, selector: string): Promise<string> =>
  page.$eval(selector, (el) => el.textContent ?? "");

/** Moves one of the page's inputs the way the prototype scripts do: the value set, then an input event. */
const setInput = (page: Page, id: string, value: number): Promise<void> =>
  page.$eval(
    `#${id}`,
    (el, v) => {
      (el as HTMLInputElement).value = String(v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    value,
  );

describe("the built site", () => {
  it("the built page is the recorded file, byte for byte", () => {
    expect(sha256(readFileSync(BUILT_PAGE))).toBe(recordedPageSha256());
  });

  it("the page loads at / with no script error, blank and with figures entered", async () => {
    const { page, errors, close } = await openPage("/");
    try {
      await page.waitForTimeout(3300);
      const blank = await text(page, "#v-prem");
      const blankAnswer = (await text(page, "#answer")).trim();
      expect(blank, "blank: no premium entered").toBe("not entered");
      expect(errors, "script errors, blank").toEqual([]);

      // The slider positions pdf_dynamic.js and saved_test.js start from.
      await setInput(page, "in-prem", 10);
      await setInput(page, "in-cap", 11);
      await setInput(page, "in-up", 4);
      await setInput(page, "in-paid-GL", 9);
      await setInput(page, "in-paid-WC", 8);
      await setInput(page, "in-paid-Property", 10);
      await page.selectOption("#in-home", "TX");
      await page.waitForTimeout(1500);
      expect(await text(page, "#v-prem"), "with figures: a premium shows").not.toBe(blank);
      const answer = (await text(page, "#answer")).trim();
      expect(answer, "with figures: the page gives an answer").not.toBe("");
      expect(answer, "with figures: the answer is no longer the blank page's").not.toBe(blankAnswer);
      // The two PDF sheets are drawn once figures are entered (a blank page has none).
      expect(await page.$$eval(".sheet", (sheets) => sheets.length), "the two PDF sheets").toBe(2);
      expect(errors, "script errors, with figures").toEqual([]);
    } finally {
      await close();
    }
  });

  it("a path with no file extension answers with the page", async () => {
    for (const route of ["/any-path", "/any-path?with=a-query", "/a/deeper/path"]) {
      const r = await fetch(app.url + route);
      expect(r.status, route).toBe(200);
      expect(r.headers.get("cache-control"), route).toBe(CACHE_NONE);
      expect(sha256(Buffer.from(await r.arrayBuffer())), route).toBe(recordedPageSha256());
    }
    const { page, errors, close } = await openPage("/any-path");
    try {
      await page.waitForTimeout(3300);
      expect(await text(page, "#v-prem")).toBe("not entered");
      expect(errors, "script errors at /any-path").toEqual([]);
    } finally {
      await close();
    }
  });

  it("GET /health is unchanged beside the page", async () => {
    const r = await fetch(`${app.url}/health`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(((await r.json()) as { ok: boolean }).ok).toBe(true);
  });
});

describe("the scripts that came with the page, against the site's main address", () => {
  it("pdf_fit.js: both PDF pages fit a letter sheet for all eight sets of figures (0 px or more to spare)", async () => {
    const run = await runScript("pdf_fit.js");
    logRun("pdf_fit.js", run);
    expect(run.exitCode, "the script ran to its end").toBe(0);

    const perSet = [...run.stdout.matchAll(/spare px: \[(-?\d+),(-?\d+)\]/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    expect(perSet.length, "eight sets of figures measured").toBe(8);
    for (const [page1, page2] of perSet) {
      expect(page1, "page 1 spare px").toBeGreaterThanOrEqual(0);
      expect(page2, "page 2 spare px").toBeGreaterThanOrEqual(0);
    }

    const last = /worst spare, page 1 and page 2: \[(-?\d+),(-?\d+)\] \| errors (\[.*\])\s*$/.exec(
      run.stdout,
    );
    expect(last, "the script's closing line").not.toBeNull();
    const worst = [Number(last![1]), Number(last![2])];
    console.log(`measured spare space, worst of eight (px): page 1 = ${worst[0]}, page 2 = ${worst[1]}`);
    expect(worst[0], "worst spare px, page 1").toBeGreaterThanOrEqual(0);
    expect(worst[1], "worst spare px, page 2").toBeGreaterThanOrEqual(0);
    expect(last![3], "script errors").toBe("[]");
  });

  it.each(["pdf_dynamic.js", "saved_test.js", "state_test.js", "phone_print_test.js", "email_test.js"])(
    "%s: every check passes, with no script error",
    async (name) => {
      const run = await runScript(name);
      logRun(name, run);
      expect(run.exitCode, "the script ran to its end").toBe(0);
      expect(run.stdout, "no failed check").not.toMatch(/^\s*FAIL /m);
      expect(run.stdout, "no failed check").not.toContain("CHECK(S) FAILED");
      expect(run.stdout).toContain("all checks passed");
      expect(run.stdout).toMatch(/\| script errors \[\]\s*$/);
      expect((run.stdout.match(/^ {2}ok {3}/gm) ?? []).length, "checks reported ok").toBeGreaterThan(0);
    },
  );
});
