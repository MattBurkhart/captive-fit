// Making the PDF from the page itself. A headless browser
// opens the site's own page, hands it a scenario through window.captiveFit.open, which must return true, and prints
// with the page's print stylesheet: letter size, backgrounds on, exactly two pages. Anything else is refused by
// name; a PDF of some other shape is never returned.
//
// What the browser may contact: the server's own origin and Google's two font hosts over
// https. Everything else is blocked, twice over:
//   - every request the page makes is routed through requestAllowed, and aborted unless it is one of those;
//   - the browser's own name resolver is told that no other host exists (HOST_RESOLVER_RULES), which also covers
//     what request routing does not see: a redirect, and anything the browser itself might fetch.
// Service workers are blocked and a WebSocket is closed before it connects. No address or HTML ever comes from a
// request: the only page opened is `origin + "/"`.
//
// The browser's sandbox is one fixed setting (PDF_BROWSER_SANDBOX), never tried both ways:
// where the host runs the server as root, Chromium refuses its sandbox and the setting is "off". What stands in for
// it: the browser is started with a short list of environment variables and so
// never holds the mail key or any other secret (browserEnvironment); it opens one page; what it is handed has been
// checked field by field (server/send_validate.ts); it can reach nothing but the three hosts above; each PDF has a
// fresh context; and the browser is closed when it has been idle.
//
// Three more refusals: the two characters the page draws its check marks with must each
// have a glyph on this machine (PDF_GLYPH_MISSING: a machine without them prints the marks as empty boxes; and
// PDF_GLYPH_CHECK_UNSURE where the machine's fonts leave that check unable to tell, see glyphCheck);
// both of the page's typefaces must have loaded (PDF_TYPEFACE_NOT_LOADED: a PDF in fallback type is never sent);
// and the page must have drawn its two sheets (PDF_NO_SHEETS).
//
// The date on the PDF. The page prints the date of the browser that draws
// it, and on the host that browser is in UTC: late in the day in the United States the emailed PDF carried
// tomorrow's date. A send may now carry the name of the visitor's time zone, and that PDF's own fresh context is
// given it as its time zone (openPage). Whether the name is a zone is the browser's to say, not a list of ours:
// browsers of different makers name some zones differently, and Node's own list is both wider and narrower than
// this browser's. A name the browser does not take is no refusal:
// the PDF is made with no zone, as before. The name configures the context and reaches nothing else: the page is
// never handed it.
//
// The browser is the project-installed Chromium headless shell under node_modules (PLAYWRIGHT_BROWSERS_PATH=0, as in
// the built-site tests): never an application bundle. playwright-core is loaded only when a browser is first
// launched. Erasable TypeScript only; no DOM types (tsconfig.server.json has none), so what runs inside the page
// reads the page's globals through the small shapes below.
import type { Browser, BrowserContext, Page } from "playwright-core";

/** The only hosts beside the server's own origin: where the page loads its two typefaces from. */
export const FONT_HOSTS: ReadonlySet<string> = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

/** Chromium's resolver: every host name fails to resolve except the font hosts (the own origin is an address). */
export const HOST_RESOLVER_RULES = [
  "MAP * ~NOTFOUND",
  "EXCLUDE 127.0.0.1",
  ...[...FONT_HOSTS].map((h) => `EXCLUDE ${h}`),
].join(", ");

/** The page's two typefaces, by the names its own stylesheet gives them (tests/readiness.mail.test.ts ties them). */
export const PAGE_TYPEFACES: readonly string[] = ["DM Sans", "IBM Plex Mono"];

/** The characters the page draws its marks with, which its typefaces lack: U+2713 and U+2715. */
export const REQUIRED_GLYPHS: readonly number[] = [0x2713, 0x2715];

/**
 * What the glyph check draws to learn how this machine draws "no glyph": U+FFFF, and U+FFFE, which must come out
 * the same. Both are noncharacters: Unicode will never assign them, a font's usual table ends by mapping 0xFFFF to
 * its missing glyph (the OpenType specification, cmap format 4), and no font is known to hold either. The check's
 * first references, U+0378 and U+0379, were merely unassigned, and a font such as GNU Unifont draws a placeholder
 * of its own for each of those.
 */
export const GLYPH_REFERENCES: readonly [number, number] = [0xffff, 0xfffe];

export type PdfErrorCode =
  | "PDF_PAGE_NOT_LOADED"
  | "PDF_SCENARIO_REFUSED"
  | "PDF_NO_SHEETS"
  | "PDF_SHEETS_NOT_READY"
  | "PDF_TYPEFACE_NOT_LOADED"
  | "PDF_GLYPH_MISSING"
  | "PDF_GLYPH_CHECK_UNSURE"
  | "PDF_NOT_TWO_PAGES"
  | "PDF_TIME_LIMIT"
  | "PDF_BUSY"
  | "PDF_STOPPING"
  | "PDF_BROWSER_FAILED";

export class PdfError extends Error {
  readonly code: PdfErrorCode;
  constructor(code: PdfErrorCode, message: string) {
    super(message);
    this.name = "PdfError";
    this.code = code;
  }
}

/** Whether the browser may request `url`: the own origin, a font host over https, or a URL that contacts nothing. */
export function requestAllowed(url: string, ownOrigin: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "about:") return true;
  if (u.origin === ownOrigin) return true;
  return u.protocol === "https:" && u.port === "" && FONT_HOSTS.has(u.hostname);
}

/** The host of a URL for a count of requests (never the whole address); "(none)" when it has none. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || "(none)";
  } catch {
    return "(unreadable)";
  }
}

/** The pages in a PDF Chromium printed: its page objects, counted (`/Type /Page`, never `/Type /Pages`). */
export function countPdfPages(pdf: Buffer): number {
  return (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;
}

/** `U+2713` for a code point. */
export const codePointName = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * The only environment variables the browser is started with: where programs, the home folder and temporary files
 * are, the language, the time zone, and where fonts are configured. Everything else in the server's environment,
 * the mail key above all, stays out of the browser's process.
 */
export const BROWSER_ENVIRONMENT_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "FONTCONFIG_PATH",
  "FONTCONFIG_FILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
];

export function browserEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of BROWSER_ENVIRONMENT_NAMES) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export interface LaunchOptions {
  /** Chromium's own sandbox: the fixed setting, PDF_BROWSER_SANDBOX. */
  sandbox: boolean;
  timeoutMs: number;
}

export async function launchBrowser(opts: LaunchOptions): Promise<Browser> {
  // Playwright reads this when it is first loaded: the browser under node_modules, as the build installed it.
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= "0";
  const { chromium } = await import("playwright-core");
  return chromium.launch({
    headless: true,
    chromiumSandbox: opts.sandbox,
    timeout: opts.timeoutMs,
    // The server owns shutdown (server/shutdown.ts). Left on, the library's own handlers take over SIGTERM for as
    // long as a browser is alive: the signal closes the browser and the server carries on. Its
    // exit handler is not one of these three and stays: whenever this process exits, the browser is killed with it.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    env: browserEnvironment(),
    args: [`--host-resolver-rules=${HOST_RESOLVER_RULES}`],
  });
}

export interface ContextOptions {
  /** The server's own origin, such as http://127.0.0.1:8787. */
  origin: string;
  /** Told of every request the page makes: its host, and whether it was let through. */
  onRequest?: (host: string, allowed: boolean) => void;
}

/**
 * A browser context that can reach only the own origin and the font hosts (the routing half of the block). With
 * `zone`, the context is given that name as its time zone. The browser does not say here whether it knows the
 * name: it says so when a page is opened in the context (openPage).
 */
export async function openGuardedContext(
  browser: Browser,
  opts: ContextOptions,
  zone?: string,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: "block",
    acceptDownloads: false,
    ...(zone === undefined ? {} : { timezoneId: zone }),
  });
  await context.route(
    () => true,
    (route) => {
      const url = route.request().url();
      const allowed = requestAllowed(url, opts.origin);
      opts.onRequest?.(hostOf(url), allowed);
      return allowed ? route.continue() : route.abort("blockedbyclient");
    },
  );
  await context.routeWebSocket(
    () => true,
    (ws) => {
      opts.onRequest?.(hostOf(ws.url()), false);
      void ws.close();
    },
  );
  return context;
}

/** What the glyph check reads of a blank page's globals. */
interface CanvasGlobals {
  document: {
    createElement(tag: "canvas"): {
      width: number;
      height: number;
      getContext(kind: "2d"): {
        clearRect(x: number, y: number, w: number, h: number): void;
        fillText(text: string, x: number, y: number): void;
        font: string;
        textBaseline: string;
      };
      toDataURL(): string;
    };
  };
}

/**
 * What the glyph check found. "agree": the two references were drawn alike, so that drawing is how this machine
 * draws a character it has no glyph for, and `missing` lists the characters drawn that way (or as nothing).
 * "differ": the machine drew the two references differently, which means some font draws something of its own for
 * them; a missing glyph then cannot be told from a present one, and nothing is claimed about any character.
 */
export type GlyphCheck = { crossCheck: "agree"; missing: number[] } | { crossCheck: "differ"; missing: null };

/**
 * Which of `codePoints` have no glyph in any font this machine holds. The browser draws each character and the two
 * references (GLYPH_REFERENCES), on a blank page, with nothing loaded from anywhere: no page of the site is
 * involved, the check is of the machine's fonts. A character that comes out exactly like the first reference, or
 * as nothing, has no glyph. The check does not trust its own reference blindly: if the second reference is not
 * drawn like the first, it says "differ" and claims nothing (the callers then refuse, by name).
 *
 * What the cross-check does not catch: a font that draws one shared glyph for every noncharacter. None is known
 * among the fonts a server holds, and Chromium does not fall back to the Mac's own last-resort font.
 */
export async function glyphCheck(
  browser: Browser,
  codePoints: readonly number[],
  references: readonly [number, number] = GLYPH_REFERENCES,
): Promise<GlyphCheck> {
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  try {
    await context.route(
      () => true,
      (route) => route.abort("blockedbyclient"),
    );
    const page = await context.newPage();
    const found = await page.evaluate(
      (a) => {
        const canvas = (globalThis as unknown as CanvasGlobals).document.createElement("canvas");
        canvas.width = 96;
        canvas.height = 96;
        const pen = canvas.getContext("2d");
        pen.clearRect(0, 0, 96, 96);
        const blank = canvas.toDataURL();
        // No function is declared in here: what runs in the page is this text itself, however the server was started.
        const all = [...a.references, ...a.points];
        const drawn: string[] = [];
        for (let i = 0; i < all.length; i++) {
          pen.clearRect(0, 0, 96, 96);
          pen.font = "48px sans-serif";
          pen.textBaseline = "top";
          pen.fillText(String.fromCodePoint(all[i]!), 16, 16);
          drawn.push(canvas.toDataURL());
        }
        const none = [blank, drawn[0]];
        return {
          agree: drawn[0] === drawn[1],
          missing: a.points.filter((_, i) => none.includes(drawn[i + 2])),
        };
      },
      { references: [...references], points: [...codePoints] },
    );
    return found.agree
      ? { crossCheck: "agree", missing: found.missing }
      : { crossCheck: "differ", missing: null };
  } finally {
    await context.close().catch(() => undefined);
  }
}

/** The refusal when the check cannot tell: PDF_GLYPH_CHECK_UNSURE, naming the two references. */
export function glyphCheckUnsure(references: readonly [number, number] = GLYPH_REFERENCES): PdfError {
  return new PdfError(
    "PDF_GLYPH_CHECK_UNSURE",
    `this machine draws ${codePointName(references[0])} and ${codePointName(references[1])} differently, so a missing glyph cannot be told from a present one`,
  );
}

/**
 * The characters of `codePoints` with no glyph on this machine. Throws PDF_GLYPH_CHECK_UNSURE where the check
 * cannot tell (glyphCheck's "differ"): it never answers "none missing" on a machine it cannot read.
 */
export async function glyphsMissing(
  browser: Browser,
  codePoints: readonly number[],
  references: readonly [number, number] = GLYPH_REFERENCES,
): Promise<number[]> {
  const found = await glyphCheck(browser, codePoints, references);
  if (found.crossCheck === "differ") throw glyphCheckUnsure(references);
  return found.missing;
}

export interface RenderOptions extends ContextOptions {
  /** Handed to the page as it is; the page checks it exactly as it checks a saved scenario. */
  scenario: unknown;
  /** The contact printed on the PDF. */
  contact: string;
  timeoutMs: number;
  /** Typefaces that must have loaded, or the PDF is refused (the send route passes the page's two). */
  requireTypefaces?: readonly string[];
  /**
   * The name of the visitor's time zone, already checked for its shape (server/send_validate.ts). It sets this
   * PDF's browser context and nothing else; left out, or not taken by the browser, the PDF is dated in the
   * server's own zone.
   */
  zone?: string;
}

export interface FontReport {
  /** Families with at least one face loaded. */
  loaded: string[];
  /** Families the page declares of which no face loaded. */
  notLoaded: string[];
}

export interface RenderedPdf {
  pdf: Buffer;
  pages: number;
  fonts: FontReport;
  /** The characters of text on the two sheets as the page drew them. */
  sheetCharacters: number;
  /**
   * Whether this PDF's browser context was set to the visitor's time zone: false when no zone was given, and when
   * the browser did not take the name. Never the name itself. (A test's stand-in may leave it out.)
   */
  zoneApplied?: boolean;
}

/** What the code below reads of the page's globals. */
interface PageGlobals {
  captiveFit?: { open?: (scenario: unknown, meta: { contact: string }) => unknown };
  document: {
    fonts: {
      ready: Promise<unknown>;
      forEach(each: (face: { family: string; status: string }) => void): void;
    };
    querySelectorAll(selector: string): ArrayLike<{ textContent: string | null }>;
  };
}

/** The sheets must hold still this long after the scenario is opened (the page draws with a short transition). */
const SETTLE_MS = 800;
const POLL_MS = 200;
/** A page that has held still this long without two sheets has drawn none for this scenario. */
const NO_SHEETS_AFTER_MS = 2500;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The context one PDF is being made in, so that it can be closed whatever happens; `over` once the PDF's time is up. */
interface HeldContext {
  context: BrowserContext | null;
  over: boolean;
}

/** A guarded context, held for closing. One that arrives after the PDF's time is up is closed at once. */
async function holdContext(
  browser: Browser,
  opts: RenderOptions,
  held: HeldContext,
  zone?: string,
): Promise<BrowserContext> {
  const context = await openGuardedContext(browser, opts, zone);
  if (held.over) {
    await context.close().catch(() => undefined);
    throw new PdfError("PDF_TIME_LIMIT", `no PDF within ${opts.timeoutMs} ms`);
  }
  held.context = context;
  return context;
}

/**
 * The context and the page of one PDF.
 *
 * With a zone, the context is given the name as its time zone and a page is opened in it. That is where the
 * browser says whether it takes the name (seen in this project's headless shell: the context is made without
 * complaint whatever the name, and opening the page fails for a name the browser does not know). So the rule is:
 * the page opened, and the name is accepted; opening it failed, for whatever reason, and the PDF is made in a
 * second fresh context with no zone, exactly as it is when no zone is given. A visitor does not lose their email
 * over the date. If the browser itself has failed, the second attempt fails too, as it would have.
 *
 * The error of the first attempt is discarded unread: it is not logged, returned or thrown again, and its text is
 * not looked at. The library's message for a name the browser refuses holds that name, which is the visitor's text.
 */
async function openPage(
  browser: Browser,
  opts: RenderOptions,
  held: HeldContext,
): Promise<{ page: Page; zoneApplied: boolean }> {
  if (opts.zone !== undefined) {
    const zoned = await holdContext(browser, opts, held, opts.zone);
    try {
      return { page: await zoned.newPage(), zoneApplied: true };
    } catch {
      held.context = null;
      await zoned.close().catch(() => undefined);
    }
  }
  const plain = await holdContext(browser, opts, held);
  return { page: await plain.newPage(), zoneApplied: false };
}

async function render(page: Page, opts: RenderOptions, deadline: number): Promise<RenderedPdf> {
  const left = (): number => Math.max(1, deadline - performance.now());
  page.setDefaultTimeout(opts.timeoutMs);
  try {
    const response = await page.goto(`${opts.origin}/`, { waitUntil: "load", timeout: left() });
    if (!response || response.status() !== 200)
      throw new PdfError(
        "PDF_PAGE_NOT_LOADED",
        `the page answered ${response ? response.status() : "nothing"}`,
      );
    await page.waitForFunction(
      () => typeof (globalThis as unknown as PageGlobals).captiveFit?.open === "function",
      undefined,
      { timeout: left() },
    );
  } catch (e) {
    if (e instanceof PdfError) throw e;
    throw new PdfError("PDF_PAGE_NOT_LOADED", "the site's own page did not load in the browser");
  }

  const opened = await page.evaluate(
    (a) => (globalThis as unknown as PageGlobals).captiveFit!.open!(a.scenario, { contact: a.contact }),
    { scenario: opts.scenario, contact: opts.contact },
  );
  if (opened !== true) throw new PdfError("PDF_SCENARIO_REFUSED", "the page did not accept the scenario");
  const openedAt = performance.now();

  const fontsReady = (): Promise<unknown> =>
    page.evaluate(() => (globalThis as unknown as PageGlobals).document.fonts.ready.then(() => true));
  await fontsReady();
  const readSheets = (): Promise<string[]> =>
    page.evaluate(() => {
      const sheets = (globalThis as unknown as PageGlobals).document.querySelectorAll(".sheet");
      const out: string[] = [];
      for (let i = 0; i < sheets.length; i++) out.push(sheets[i]!.textContent ?? "");
      return out;
    });
  let previous: string | null = null;
  let sheetCharacters: number;
  for (;;) {
    const sheets = await readSheets();
    const text = sheets.join("|");
    const since = performance.now() - openedAt;
    const still = text === previous && since >= SETTLE_MS;
    if (still && sheets.length === 2 && text.length > 1) {
      sheetCharacters = text.length;
      break;
    }
    if (still && since >= NO_SHEETS_AFTER_MS)
      throw new PdfError(
        "PDF_NO_SHEETS",
        `the page drew ${sheets.length} sheet(s) for this scenario, not the two of its PDF`,
      );
    previous = text;
    if (left() <= POLL_MS)
      throw new PdfError("PDF_SHEETS_NOT_READY", "the page's sheets did not hold still in time");
    await sleep(POLL_MS);
  }

  await page.emulateMedia({ media: "print" });
  await fontsReady();
  const fonts = await page.evaluate(() => {
    const families = new Map<string, boolean>();
    (globalThis as unknown as PageGlobals).document.fonts.forEach((face) => {
      const family = face.family.replace(/^["']|["']$/g, "");
      families.set(family, (families.get(family) ?? false) || face.status === "loaded");
    });
    const loaded: string[] = [];
    const notLoaded: string[] = [];
    families.forEach((ok, family) => (ok ? loaded : notLoaded).push(family));
    return { loaded: loaded.sort(), notLoaded: notLoaded.sort() };
  });
  const absent = (opts.requireTypefaces ?? []).filter((family) => !fonts.loaded.includes(family));
  if (absent.length)
    throw new PdfError(
      "PDF_TYPEFACE_NOT_LOADED",
      `the page's typeface(s) did not load: ${absent.join(", ")}; a PDF in fallback type is not made`,
    );

  const pdf = await page.pdf({ format: "Letter", preferCSSPageSize: true, printBackground: true });
  const pages = countPdfPages(pdf);
  if (pages !== 2) throw new PdfError("PDF_NOT_TWO_PAGES", `the PDF has ${pages} page(s), not two`);
  return { pdf, pages, fonts, sheetCharacters };
}

/**
 * One PDF from the page: a fresh guarded context (in the visitor's time zone when one was given and the browser
 * takes it, openPage), the scenario opened, two pages printed. Past `timeoutMs` the context is closed and
 * PDF_TIME_LIMIT is thrown; any failure of the page or the browser is a PdfError or the browser's own error, never
 * a PDF of some other shape. The context, and with it the zone, is this PDF's alone.
 */
export async function renderPdf(browser: Browser, opts: RenderOptions): Promise<RenderedPdf> {
  const deadline = performance.now() + opts.timeoutMs;
  const held: HeldContext = { context: null, over: false };
  let timer: NodeJS.Timeout | undefined;
  const work = openPage(browser, opts, held).then(async (opened) => ({
    ...(await render(opened.page, opts, deadline)),
    zoneApplied: opened.zoneApplied,
  }));
  // The loser of the race below must not become an unhandled rejection when the context closes under it.
  work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new PdfError("PDF_TIME_LIMIT", `no PDF within ${opts.timeoutMs} ms`)),
          opts.timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    held.over = true;
    await held.context?.close().catch(() => undefined);
  }
}

// ---- one browser, a short queue ----

/** From the moment a PDF is asked for: the page gives up on the whole request at 30 s, so the PDF has less. */
export const PDF_BUDGET_MS = 22_000;
/** A PDF is not started with less time than this left. */
const LEAST_RENDER_MS = 2_000;
export const PDF_LAUNCH_TIME_LIMIT_MS = 15_000;
/** The browser is closed when no PDF has been asked for in this long. */
export const PDF_IDLE_CLOSE_MS = 120_000;

export interface PdfServiceOptions {
  /** The server's own origin, read when a PDF is made. */
  origin: () => string;
  sandbox: boolean;
  /** PDFs that may wait while one is being made; one more is refused (PDF_BUSY). */
  queueMax: number;
  /** One PDF's time limit. */
  timeLimitMs: number;
  idleCloseMs?: number;
  budgetMs?: number;
  /** The glyph check's two references (tests pass a pair that differs, to show the check failing closed). */
  glyphReferences?: readonly [number, number];
}

export interface PdfServiceStatus {
  browser: "open" | "closed";
  /** PDFs being made or waiting. */
  inFlight: number;
  /** Browsers launched since the server started. */
  launches: number;
  /**
   * The required characters with no glyph, by name, as the last launch found them; null before any launch, and
   * null where the check could not tell (glyphCrossCheck "differ").
   */
  glyphsMissing: string[] | null;
  /** Whether the check's two references were drawn alike at the last launch; null before any launch. */
  glyphCrossCheck: "agree" | "differ" | null;
}

export interface PdfService {
  /**
   * Makes one PDF, in turn. Throws PdfError by name, or the browser's own error. `zone`, when given, is the name of
   * the visitor's time zone: it sets that PDF's browser context and no other.
   */
  make(scenario: unknown, contact: string, zone?: string): Promise<RenderedPdf>;
  status(): PdfServiceStatus;
  /**
   * The server is stopping: no new PDF is taken, and those still waiting for the browser are refused at once
   * (PDF_STOPPING). The one being made carries on.
   */
  stop(): void;
  /** Stops, and closes the browser now, under whatever PDF is being made (which then fails). */
  halt(): Promise<void>;
  /** Stops, waits for what is in flight, then closes the browser. */
  close(): Promise<void>;
}

export function createPdfService(opts: PdfServiceOptions): PdfService {
  const idleCloseMs = opts.idleCloseMs ?? PDF_IDLE_CLOSE_MS;
  const budgetMs = opts.budgetMs ?? PDF_BUDGET_MS;
  const references = opts.glyphReferences ?? GLYPH_REFERENCES;
  let browser: Browser | null = null;
  let glyphs: GlyphCheck | null = null;
  let launches = 0;
  let inFlight = 0;
  let tail: Promise<void> = Promise.resolve();
  let idle: NodeJS.Timeout | undefined;
  let stopping = false;
  /** The PDFs asked for and not yet begun: each can be refused before its turn comes. */
  const waiting = new Set<{ refuse(): void }>();
  const stoppingError = (): PdfError => new PdfError("PDF_STOPPING", "the server is stopping");

  const stop = (): void => {
    stopping = true;
    clearTimeout(idle);
    for (const entry of [...waiting]) entry.refuse();
  };

  const shut = async (): Promise<void> => {
    const b = browser;
    browser = null;
    await b?.close().catch(() => undefined);
  };

  /** The one browser, launched when first needed and again if it has gone; its glyphs checked at each launch. */
  const ready = async (): Promise<Browser> => {
    if (browser?.isConnected()) return browser;
    browser = null;
    let launched: Browser;
    try {
      launched = await launchBrowser({ sandbox: opts.sandbox, timeoutMs: PDF_LAUNCH_TIME_LIMIT_MS });
    } catch {
      throw new PdfError(
        "PDF_BROWSER_FAILED",
        `the browser did not start with its sandbox ${opts.sandbox ? "on" : "off"} (PDF_BROWSER_SANDBOX)`,
      );
    }
    launches++;
    try {
      glyphs = await glyphCheck(launched, REQUIRED_GLYPHS, references);
    } catch {
      await launched.close().catch(() => undefined);
      throw new PdfError("PDF_BROWSER_FAILED", "the browser could not check its fonts");
    }
    browser = launched;
    return launched;
  };

  const one = async (
    scenario: unknown,
    contact: string,
    askedAt: number,
    zone: string | undefined,
  ): Promise<RenderedPdf> => {
    clearTimeout(idle);
    const left = budgetMs - (performance.now() - askedAt);
    if (left < LEAST_RENDER_MS)
      throw new PdfError("PDF_TIME_LIMIT", "the PDF waited too long for the browser");
    const b = await ready();
    // Refused before anything is drawn: where the check cannot tell, and where it can and a mark has no glyph.
    if (glyphs?.crossCheck === "differ") throw glyphCheckUnsure(references);
    if (glyphs?.missing.length)
      throw new PdfError(
        "PDF_GLYPH_MISSING",
        `no font on this machine holds ${glyphs.missing.map(codePointName).join(" and ")}`,
      );
    return renderPdf(b, {
      origin: opts.origin(),
      scenario,
      contact,
      timeoutMs: Math.max(LEAST_RENDER_MS, Math.min(opts.timeLimitMs, left)),
      requireTypefaces: PAGE_TYPEFACES,
      ...(zone === undefined ? {} : { zone }),
    });
  };

  return {
    make(scenario, contact, zone) {
      if (stopping) return Promise.reject(stoppingError());
      if (inFlight > opts.queueMax)
        return Promise.reject(new PdfError("PDF_BUSY", `${opts.queueMax} PDFs are already waiting`));
      inFlight++;
      const askedAt = performance.now();
      return new Promise<RenderedPdf>((resolve, reject) => {
        const entry = {
          refused: false,
          refuse(): void {
            entry.refused = true;
            waiting.delete(entry);
            reject(stoppingError());
          },
        };
        waiting.add(entry);
        tail = tail
          .then(async () => {
            // Its turn has come. Refused while it waited: nothing is made. Otherwise it can no longer be refused.
            if (entry.refused) return;
            waiting.delete(entry);
            try {
              resolve(await one(scenario, contact, askedAt, zone));
            } catch (e) {
              reject(e);
            }
          })
          .then(() => {
            inFlight--;
            if (inFlight === 0 && !stopping) {
              idle = setTimeout(() => void shut(), idleCloseMs);
              idle.unref();
            }
          });
      });
    },
    status: () => ({
      browser: browser?.isConnected() ? "open" : "closed",
      inFlight,
      launches,
      glyphsMissing: glyphs?.missing ? glyphs.missing.map(codePointName) : null,
      glyphCrossCheck: glyphs ? glyphs.crossCheck : null,
    }),
    stop,
    async halt() {
      stop();
      await shut();
    },
    async close() {
      stop();
      await tail;
      await shut();
    },
  };
}
