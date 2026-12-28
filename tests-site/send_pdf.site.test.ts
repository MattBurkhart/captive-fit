// The real send route against the built site, with the mail stand-in. The real server is started on dist/web in a
// test environment
// (stand-ins are allowed only there), with SEND_PDF on; the project-installed headless Chromium shell makes each
// PDF from the site's own page; the stand-in writes each message to a mailbox file in a temporary folder.
//   - one send is one message: to the visitor, Bcc and Reply-To from the server's settings, fixed text, and a
//     two-page PDF whose text carries the scenario's figures (read with pdfjs-dist, a development-only package);
//   - the page's own Send button, pressed in a browser, goes through the real route and says "Sent";
//   - markup in a name is printed as text and runs nothing;
//   - a scenario that draws no sheets is refused by name and nothing is sent; so is workers' compensation alone in
//     a state-fund state, which the page will not open;
//   - the date on the emailed PDF is the visitor's: two sends that differ only in the time
//     zone's name are dated by their zones, a send with no zone by the server's, a name the browser does not take
//     is no refusal and is in no log, and the page's own Send button sends the visitor's zone;
//   - the two characters of the page's marks have glyphs here, and a character that cannot have one is reported;
//   - a typeface that did not load is refused by name; one browser makes the PDFs in turn, and one too many waiting
//     is refused by name; on Linux, the browser's processes do not hold the mail key.
// Run `npm run build` first. A run needs the network (Google Fonts).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Browser } from "playwright-core";
import { startServer, WEB_DIR, type RunningApp } from "../server/index.ts";
import { PAGE_FILE } from "../server/static.ts";
import {
  countPdfPages,
  createPdfService,
  glyphCheck,
  glyphsMissing,
  GLYPH_REFERENCES,
  launchBrowser,
  PAGE_TYPEFACES,
  PdfError,
  renderPdf,
} from "../server/pdf_maker.ts";
import { createProofRunner } from "../server/pdf_proof.ts";
import { SEND_PDF_PATH } from "../server/send_pdf.ts";
import { REPORT_FILENAME, REPORT_SUBJECT, REPORT_TEXT } from "../server/mail_text.ts";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= "0";
/**
 * Three tests in this file run on Linux only (they read /proc, or choose fonts through fontconfig). None of them
 * skips silently: the last test of the file names each one where it is skipped, and fails on CI unless the platform
 * is Linux.
 */
const ON_LINUX = process.platform === "linux";
const NO_MAIL_KEY = "on Linux, the browser's processes do not hold the mail key (read from /proc)";

/** A made-up key in this process's environment, to prove the browser's processes never receive it. */
const KEY_MARKER = "re_test_marker_never_in_the_browser_4f2a";
process.env.RESEND_API_KEY = KEY_MARKER;

let app: RunningApp;
let dataDir: string;
const logged: string[] = [];

/** Another server on this machine, standing for "anywhere else": it must never hear from the server's browser. */
let other: http.Server;
let otherPort: number;
let otherHits = 0;

beforeAll(async () => {
  const built = path.join(WEB_DIR, PAGE_FILE);
  if (!existsSync(built)) throw new Error(`${built} is missing: run npm run build first`);
  dataDir = mkdtempSync(path.join(tmpdir(), "captive-fit-send-site-"));
  other = http.createServer((_req, res) => {
    otherHits++;
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
    res.end("elsewhere");
  });
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
  otherPort = (other.address() as AddressInfo).port;
  app = await startServer({
    port: 0,
    env: {
      NODE_ENV: "test",
      ADAPTERS: "local",
      DATA_DIR: dataDir,
      SEND_PDF: "on",
      // Off, as on the host: CI's machine cannot start Chromium's sandbox either.
      PDF_BROWSER_SANDBOX: "off",
      // Every request here comes from this machine; the limits have their own tests (tests/server.send_*.test.ts).
      SEND_LIMIT_PER_ADDRESS_PER_HOUR: "100",
      SEND_LIMIT_PER_RECIPIENT_PER_DAY: "100",
    },
    sendLog: (line) => logged.push(line),
  });
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((r) => other.close(() => r()));
});

interface MailboxLine {
  kind: string;
  from: string;
  to: string;
  bcc: string;
  replyTo: string;
  subject: string;
  text: string;
  attachment: { filename: string; contentType: string; bytes: number; base64: string };
}

const mailbox = (): MailboxLine[] => {
  const file = path.join(dataDir, "mailbox.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MailboxLine);
};

/** The pages and the text of a PDF, read with pdfjs-dist. */
async function readPdf(pdf: Buffer): Promise<{ pages: number; text: string }> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: false });
  const doc = await task.promise;
  const parts: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    parts.push(content.items.map((item) => ("str" in item ? item.str : "")).join(" "));
  }
  const pages = doc.numPages;
  await task.destroy();
  return { pages, text: parts.join("\n").replace(/\s+/g, " ") };
}

/**
 * Whether a PDF's text holds a phrase. A PDF keeps text as runs of glyphs, and where one run ends and the next
 * begins is the printer's business, so the two are compared with every space taken out.
 */
const squash = (s: string): string => s.replace(/\s+/g, "");
const holds = (text: string, phrase: string): boolean => squash(text).includes(squash(phrase));

const scenario = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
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
  ...over,
});

const send = (
  to: string,
  s: Record<string, unknown>,
  contact = "captivefit@realtech.one",
  /** The name of the visitor's time zone, as the page sends it; left out, no field. */
  zone?: string,
): Promise<Response> =>
  fetch(app.url + SEND_PDF_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to, scenario: s, contact, ...(zone === undefined ? {} : { zone }) }),
  });

// ---- the date a PDF prints ----

const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";
/** Every date a PDF's text holds in the form the page prints ("November 17, 2026"), spaces out, each once. */
const datesIn = (text: string): string[] => [
  ...new Set(squash(text).match(new RegExp(`(?:${MONTHS})\\d{1,2},\\d{4}`, "g")) ?? []),
];
/** Today's date in a zone, as the page prints it, spaces out; with no zone, in this process's (the server's) own. */
const dateIn = (zone?: string): string =>
  squash(
    new Date().toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
      ...(zone === undefined ? {} : { timeZone: zone }),
    }),
  );
/** Two zones 25 hours apart: at every moment their dates differ, so one of them always differs from the server's. */
const EAST = "Pacific/Kiritimati";
const WEST = "Pacific/Pago_Pago";
/** Of those two, the one whose date is not the server's right now. */
const zoneAwayFromServer = (): string => (dateIn(EAST) !== dateIn() ? EAST : WEST);

describe("POST /send-pdf with the mail stand-in", () => {
  it("one send is one message to the visitor, with a two-page PDF whose text carries the scenario's figures", async () => {
    const consoleLog = vi.spyOn(console, "log");
    const before = mailbox().length;
    const res = await send("owner@example.com", scenario());
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // The logs of the send: the route's one line, and nothing on the console, hold no address and no figure.
    const lines = [...logged, ...consoleLog.mock.calls.map((c) => c.join(" "))].join("\n");
    consoleLog.mockRestore();
    expect(logged[logged.length - 1]).toMatch(/^send-pdf: SENT \(200; pdf \d+ ms, mail \d+ ms\)$/);
    for (const leaked of [
      "owner@example.com",
      "Jordan",
      "Lone Star",
      "2500",
      "captivefit@realtech.one",
      "TX",
    ])
      expect(lines, leaked).not.toContain(leaked);

    const box = mailbox();
    expect(box.length).toBe(before + 1);
    const m = box[box.length - 1]!;
    expect(m).toMatchObject({
      kind: "report",
      from: "Captive Fit <reports@captivefit.realtech.one>",
      to: "owner@example.com",
      bcc: "captivefit@realtech.one",
      replyTo: "captivefit@realtech.one",
      subject: REPORT_SUBJECT,
      text: REPORT_TEXT,
    });
    expect(m.attachment.filename).toBe(REPORT_FILENAME);
    expect(m.attachment.contentType).toBe("application/pdf");
    const pdf = Buffer.from(m.attachment.base64, "base64");
    expect(pdf.length).toBe(m.attachment.bytes);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(countPdfPages(pdf)).toBe(2);

    const read = await readPdf(pdf);
    console.info(`---- the emailed PDF's text ----\n${read.text}`);
    expect(read.pages).toBe(2);
    // The scenario's figures, as the page prints them (thousands of dollars in; $1M, $2.5M, $75k, $60k out).
    for (const figure of ["$1M", "$2.5M", "$75k", "$60k", "$50k", "Texas", "Lone Star Fuel", "Jordan Lee"])
      expect(holds(read.text, figure), figure).toBe(true);
    expect(holds(read.text, "captivefit@realtech.one")).toBe(true);
    // The page's marks are in the text as the characters themselves.
    expect(read.text).toContain("✓");
  });

  it("markup in a name is printed as text and runs nothing", async () => {
    const hitsBefore = otherHits;
    const name = "<img src=x onerror=alert(1)>";
    const company = `<script>fetch("http://127.0.0.1:${otherPort}/")</script>`;
    const res = await send("owner@example.com", scenario({ name, company }));
    expect(res.status, await res.clone().text()).toBe(200);
    const box = mailbox();
    const read = await readPdf(Buffer.from(box[box.length - 1]!.attachment.base64, "base64"));
    expect(read.pages).toBe(2);
    expect(holds(read.text, "<img src=x onerror=alert(1)>")).toBe(true);
    expect(holds(read.text, `<script>fetch("http://127.0.0.1:${otherPort}/")</script>`)).toBe(true);
    expect(otherHits, "requests that reached the other server").toBe(hitsBefore);
  });

  it("the contact is the visitor's text on the PDF, and changes nothing about who the message goes to or from", async () => {
    const res = await send("owner@example.com", scenario(), "Ask for Pat, 555 0100");
    expect(res.status).toBe(200);
    const box = mailbox();
    const m = box[box.length - 1]!;
    expect(m).toMatchObject({
      from: "Captive Fit <reports@captivefit.realtech.one>",
      to: "owner@example.com",
      bcc: "captivefit@realtech.one",
      replyTo: "captivefit@realtech.one",
    });
    const read = await readPdf(Buffer.from(m.attachment.base64, "base64"));
    expect(holds(read.text, "Ask for Pat, 555 0100")).toBe(true);
  });

  it("workers' compensation only, in a state-fund state: the page will not open the scenario, so the route refuses it by name and sends nothing", async () => {
    // The page leaves workers' compensation out of the captive in the three state-fund states. With claims on that
    // line only, the page gives no answer and no sheets, and returns false from window.captiveFit.open. So there
    // is one outcome only: the name the route gives a scenario the page will not open.
    for (const home of ["ND", "OH", "WA"]) {
      const before = mailbox().length;
      const loggedBefore = logged.length;
      const res = await send("owner@example.com", scenario({ home, paid: { GL: 0, WC: 50, Property: 0 } }));
      const answer = (await res.json()) as { code?: string; ok?: boolean; message?: string };
      console.info(`---- WC only in ${home} ---- ${res.status} ${JSON.stringify(answer)}`);
      expect(res.status, home).toBe(422);
      expect(answer.code, home).toBe("PDF_SCENARIO_REFUSED");
      expect(answer.ok, home).toBeUndefined();
      expect(mailbox().length, `${home}: nothing was sent`).toBe(before);
      expect(logged.slice(loggedBefore), home).toEqual(["send-pdf: PDF_SCENARIO_REFUSED (422)"]);
    }
  });

  it("the control: the same claims in a state with no state fund (Texas) still send a two-page PDF", async () => {
    // What is refused above is the state-fund rule, not workers' compensation alone. With these figures open
    // returns true in Texas and the page draws its two sheets.
    const before = mailbox().length;
    const res = await send(
      "owner@example.com",
      scenario({ home: "TX", paid: { GL: 0, WC: 50, Property: 0 } }),
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const box = mailbox();
    expect(box.length).toBe(before + 1);
    const read = await readPdf(Buffer.from(box[box.length - 1]!.attachment.base64, "base64"));
    console.info(`---- WC only in Texas: the PDF (${read.pages} pages) ----\n${read.text}`);
    expect(read.pages).toBe(2);
    for (const figure of ["$50k", "Texas"]) expect(holds(read.text, figure), figure).toBe(true);
  });
});

// The page prints the date of the browser that draws it. The server's PDF browser is in the server's zone (UTC on
// the host), so a send made in the evening in the United States would carry tomorrow's date. So the page sends its
// zone's name, and that PDF's browser context is given it.
describe("the date on the emailed PDF is the visitor's", () => {
  /** One send through the real route; the dates its PDF prints, and what that zone's date was around the send. */
  async function sendDated(
    to: string,
    zone: string | undefined,
  ): Promise<{ dates: string[]; around: string[]; text: string }> {
    const before = mailbox().length;
    const earlier = dateIn(zone);
    const res = await send(to, scenario(), undefined, zone);
    expect(res.status, await res.clone().text()).toBe(200);
    const later = dateIn(zone);
    const box = mailbox();
    expect(box.length).toBe(before + 1);
    const read = await readPdf(Buffer.from(box[box.length - 1]!.attachment.base64, "base64"));
    expect(read.pages).toBe(2);
    // `around` is one date, or two if the zone's midnight passed while the PDF was being made.
    return { dates: datesIn(read.text), around: [...new Set([earlier, later])], text: read.text };
  }

  const launches = async (): Promise<number> =>
    ((await (await fetch(`${app.url}/health`)).json()) as { sendPdf: { launches: number } }).sendPdf.launches;

  it("two sends that differ only in zone are dated a day or more apart, each by its own zone; a send with no zone after them is dated by the server's", async () => {
    // The zone whose date is not the server's goes second, so the send with no zone that follows it shows that
    // nothing of it is left behind: that PDF and no other.
    const away = zoneAwayFromServer();
    const first = away === EAST ? WEST : EAST;
    const a = await sendDated("zones@example.com", first);
    const launched = await launches();
    const b = await sendDated("zones@example.com", away);
    const none = await sendDated("zones@example.com", undefined);
    console.info(
      `---- the date by zone ---- ${first}: ${a.dates.join()} | ${away}: ${b.dates.join()} | no zone (the server's): ${none.dates.join()}`,
    );
    // Each PDF prints one date, and it is its zone's.
    for (const [sent, name] of [
      [a, first],
      [b, away],
      [none, "no zone"],
    ] as const) {
      expect(sent.dates.length, `${name}: one date on the PDF`).toBe(1);
      expect(sent.around, `${name}: the date is that zone's`).toContain(sent.dates[0]);
    }
    // Two zones 25 hours apart never share a date: the zone decided it.
    expect(a.dates[0]).not.toBe(b.dates[0]);
    // The send with no zone is dated as before, by the server's own zone (checked above), and so not by the zone
    // of the send before it. That last holds whenever the two zones' dates differ, which is how `away` was chosen;
    // it can fail to hold only if a midnight passed during this test, and then it is passed over by name.
    if (none.around.some((date) => b.around.includes(date)))
      console.info(
        "PASSED OVER, by name: 'the send with no zone is not dated by the zone before it' (a midnight passed during the test, so the server's date and that zone's were the same)",
      );
    else expect(none.dates[0]).not.toBe(b.dates[0]);
    // All three were made by the one browser: the zone belonged to each PDF's own context.
    expect(await launches()).toBe(launched);
    // The name configures the browser and is printed nowhere.
    for (const sent of [a, b, none])
      for (const leaked of ["Kiritimati", "Pago", "Pacific/"])
        expect(holds(sent.text, leaked), leaked).toBe(false);
  });

  it("a well-formed name the browser does not take is not a refusal: the PDF is sent, dated by the server's zone, and the name is in no log", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const loggedBefore = logged.length;
    try {
      // Not through sendDated: Node does not know this name either, so the date to expect is asked for with no
      // zone, which is the server's own.
      const before = mailbox().length;
      const earlier = dateIn();
      const res = await send("zones@example.com", scenario(), undefined, "Mars/Olympus");
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      const later = dateIn();
      const heard = spies
        .flatMap((spy) => spy.mock.calls.map((c) => c.join(" ")))
        .concat(logged.slice(loggedBefore))
        .join("\n");
      const box = mailbox();
      expect(box.length).toBe(before + 1);
      const read = await readPdf(Buffer.from(box[box.length - 1]!.attachment.base64, "base64"));
      expect(read.pages).toBe(2);
      const dates = datesIn(read.text);
      expect(dates.length).toBe(1);
      expect([earlier, later], "dated by the server's own zone").toContain(dates[0]);
      // One line for the send, in its usual form.
      expect(logged.slice(loggedBefore).length).toBe(1);
      expect(logged[logged.length - 1]).toMatch(/^send-pdf: SENT \(200; pdf \d+ ms, mail \d+ ms\)$/);
      // The library's own error for a name the browser refuses holds that name. It is discarded unread: nothing
      // of it is in the route's log or on the console.
      for (const leaked of ["Mars", "Olympus", "timezone", "Invalid"])
        expect(heard, leaked).not.toContain(leaked);
      for (const leaked of ["Mars/Olympus", "Olympus"]) expect(holds(read.text, leaked), leaked).toBe(false);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("the page's own Send button, against the real route", () => {
  let browser: Browser;
  beforeAll(async () => {
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("a visitor enters figures, opens the PDF view, types an address and presses Send: the page says Sent", async () => {
    const before = mailbox().length;
    // The visitor's browser is in a time zone whose date is not the server's just now. The
    // page sends that zone's name with the scenario, and the emailed PDF must carry the visitor's own date.
    const visitorZone = zoneAwayFromServer();
    const visitorDateEarlier = dateIn(visitorZone);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      timezoneId: visitorZone,
    });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(`${app.url}/`);
      await page.waitForSelector("#in-prem", { state: "attached" });
      await page.waitForTimeout(3300);
      // The slider positions email_test.js uses: $1M of premium, $2.5M of capital, Texas.
      const set = (id: string, v: number): Promise<void> =>
        page.$eval(
          `#${id}`,
          (el, value) => {
            (el as HTMLInputElement).value = String(value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          },
          v,
        );
      await page.fill("#in-name", "Jordan Lee");
      await page.fill("#in-company", "Lone Star Fuel");
      await page.selectOption("#in-home", "TX");
      await set("in-prem", 10);
      await set("in-cap", 11);
      await set("in-up", 4);
      await set("in-paid-GL", 9);
      await set("in-paid-WC", 8);
      await set("in-paid-Property", 10);
      await page.waitForTimeout(1300);
      await page.click("#pdf-btn");
      await page.waitForTimeout(700);
      await page.fill("#mail-to", "visitor@example.com");
      await page.click("#mail-send");
      await page.waitForFunction(
        () => (document.querySelector("#mail-said")?.textContent ?? "") !== "Sending…",
        undefined,
        { timeout: 30_000 },
      );
      expect(await page.textContent("#mail-said")).toBe(
        "Sent. Look for it from reports@captivefit.realtech.one.",
      );
      expect(errors, "script errors").toEqual([]);

      const box = mailbox();
      expect(box.length).toBe(before + 1);
      const m = box[box.length - 1]!;
      expect(m.to).toBe("visitor@example.com");
      expect(m.bcc).toBe("captivefit@realtech.one");
      // The emailed PDF says what the visitor's own page says: the same two sheets, word for word.
      const sheets = (await page.$$eval(".sheet", (els) => els.map((s) => s.textContent ?? "").join(" ")))
        .replace(/\s+/g, " ")
        .trim();
      const read = await readPdf(Buffer.from(m.attachment.base64, "base64"));
      expect(read.pages).toBe(2);
      for (const figure of ["$1M", "$2.5M", "Texas", "Lone Star Fuel", "Jordan Lee"]) {
        expect(holds(sheets, figure), figure).toBe(true);
        expect(holds(read.text, figure), figure).toBe(true);
      }
      // The date: the one on the visitor's own sheet, in the visitor's zone, is the one on the emailed PDF.
      const sheetDate = squash(await page.$eval(".sheet .pd-meta span", (el) => el.textContent ?? ""));
      const visitorDates = [...new Set([visitorDateEarlier, dateIn(visitorZone)])];
      const pdfDates = datesIn(read.text);
      console.info(
        `---- the Send button, a visitor in ${visitorZone} ---- the visitor's sheet: ${sheetDate} | the emailed PDF: ${pdfDates.join()} | the server's own date: ${dateIn()}`,
      );
      expect(visitorDates, "the visitor's sheet carries the visitor's date").toContain(sheetDate);
      expect(pdfDates.length, "one date on the emailed PDF").toBe(1);
      // The same date, unless the visitor's midnight passed between the page drawing its sheet and the send.
      expect(visitorDates, "the emailed PDF carries the visitor's date").toContain(pdfDates[0]);
      if (visitorDates.length === 1) expect(pdfDates[0]).toBe(sheetDate);
    } finally {
      await context.close();
    }
  });
});

describe("what the PDF maker refuses, with the real browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchBrowser({ sandbox: false, timeoutMs: 30_000 });
  });
  afterAll(async () => {
    await browser?.close();
  });

  it("the page's two marks have glyphs on this machine; a character that cannot have one is reported missing", async () => {
    // A probe that is merely unassigned (such as U+0380) proves nothing: the premise "assigned to no character, so
    // no font holds it" is false. GNU Unifont, which CI's browser step installs, draws a placeholder of its own
    // for unassigned code points, and CI found a glyph for U+0380.
    // The probes are noncharacters, whose premise has been shown, not assumed: U+FFFE, U+1FFFE and U+10FFFF
    // are drawn as the plain missing box by this browser on a Mac, and on Ubuntu 24.04 with fonts-unifont 15.1.01
    // fontconfig lists no font for any of them. The check must say they are missing, or it proves nothing.
    expect(GLYPH_REFERENCES).toEqual([0xffff, 0xfffe]);
    expect(await glyphsMissing(browser, [0x2713, 0x2715, 0xfffe])).toEqual([0xfffe]);
    expect(await glyphsMissing(browser, [0x0041, 0x20ac])).toEqual([]);
    expect(await glyphsMissing(browser, [0x1fffe, 0x10ffff])).toEqual([0x1fffe, 0x10ffff]);
    // The check's own cross-check: this machine draws its two references alike, so its answer can be relied on.
    expect(await glyphCheck(browser, [0x2713, 0x2715])).toEqual({ crossCheck: "agree", missing: [] });
  });

  it("the check fails closed: where its two references are not drawn alike it claims nothing, and every caller refuses by name", async () => {
    // "A" and "B" stand for a machine whose fonts draw something of their own for each reference (as Unifont does
    // for U+0378 and U+0379, the check's first references). They are drawn differently on every machine.
    const unlike: readonly [number, number] = [0x0041, 0x0042];
    expect(await glyphCheck(browser, [0x2713, 0x2715], unlike)).toEqual({
      crossCheck: "differ",
      missing: null,
    });
    let caught: unknown;
    try {
      await glyphsMissing(browser, [0x2713, 0x2715], unlike);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PdfError);
    expect((caught as PdfError).code).toBe("PDF_GLYPH_CHECK_UNSURE");
    expect((caught as PdfError).message).toBe(
      "this machine draws U+0041 and U+0042 differently, so a missing glyph cannot be told from a present one",
    );

    // The send route's PDF maker refuses every PDF, by that name, and says so in its status.
    const service = createPdfService({
      origin: () => app.url,
      sandbox: false,
      queueMax: 1,
      timeLimitMs: 15_000,
      glyphReferences: unlike,
    });
    try {
      let refused: unknown;
      try {
        await service.make(scenario({ id: "sent", savedAt: "" }), "captivefit@realtech.one");
      } catch (e) {
        refused = e;
      }
      expect(refused).toBeInstanceOf(PdfError);
      expect((refused as PdfError).code).toBe("PDF_GLYPH_CHECK_UNSURE");
      await new Promise((r) => setTimeout(r, 50));
      expect(service.status()).toMatchObject({ launches: 1, glyphsMissing: null, glyphCrossCheck: "differ" });
    } finally {
      await service.close();
    }

    // The proof fails by the same name, makes no PDF, and prints the cross-check beside a line per character.
    const proof = await createProofRunner({ sandbox: false, glyphReferences: unlike })(app.url);
    expect(proof.pdf).toBeNull();
    expect(proof.result.ok).toBe(false);
    expect(proof.result.failure?.code).toBe("PDF_GLYPH_CHECK_UNSURE");
    expect(proof.result.renders).toEqual([]);
    expect(proof.result.glyphs).toEqual({
      characters: { "U+2713": "cannot tell", "U+2715": "cannot tell" },
      crossCheck: "differ",
      references: ["U+0041", "U+0042"],
      checked: ["U+2713", "U+2715"],
      missing: null,
    });
  });

  it("a typeface that did not load is refused by name: a PDF in fallback type is never made", async () => {
    const options = {
      origin: app.url,
      scenario: scenario({ id: "sent", savedAt: "" }),
      contact: "captivefit@realtech.one",
      timeoutMs: 20_000,
    };
    const made = await renderPdf(browser, { ...options, requireTypefaces: PAGE_TYPEFACES });
    expect(made.pages).toBe(2);
    expect(made.fonts).toEqual({ loaded: ["DM Sans", "IBM Plex Mono"], notLoaded: [] });
    let caught: unknown;
    try {
      await renderPdf(browser, { ...options, requireTypefaces: ["DM Sans", "A Typeface The Page Lacks"] });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(PdfError);
    expect((caught as PdfError).code).toBe("PDF_TYPEFACE_NOT_LOADED");
    expect((caught as PdfError).message).toContain("A Typeface The Page Lacks");
  });

  it("the browser decides whether a name is a time zone: one it takes sets that PDF's date, one it does not take leaves the server's, and neither is a refusal", async () => {
    // No list of ours is asked. The name is given to the PDF's own context,
    // and the browser says whether it takes it when the page is opened; if that fails the PDF is made with no
    // zone. `zoneApplied` says which happened, and never the name.
    const options = {
      origin: app.url,
      scenario: scenario({ id: "sent", savedAt: "" }),
      contact: "captivefit@realtech.one",
      timeoutMs: 20_000,
      requireTypefaces: PAGE_TYPEFACES,
    };
    const dated = async (zone?: string): Promise<{ applied: boolean | undefined; dates: string[] }> => {
      const made = await renderPdf(browser, { ...options, ...(zone === undefined ? {} : { zone }) });
      expect(made.pages, zone ?? "no zone").toBe(2);
      return { applied: made.zoneApplied, dates: datesIn((await readPdf(made.pdf)).text) };
    };
    const oneOf = (zone?: string): string[] => [dateIn(zone)];

    const none = await dated();
    expect(none.applied, "no zone given").toBe(false);

    // Taken: the two far-apart zones, and the two names browsers of different makers give one zone.
    for (const zone of [EAST, WEST, "Asia/Calcutta", "Asia/Kolkata"]) {
      const expected = oneOf(zone);
      const made = await dated(zone);
      expected.push(dateIn(zone));
      expect(made.applied, zone).toBe(true);
      expect(made.dates.length, zone).toBe(1);
      expect(expected, `${zone}: that zone's date`).toContain(made.dates[0]);
    }

    // Not taken: well-formed, and no zone. The PDF is made all the same, in the server's own zone.
    const expected = oneOf();
    const refused = await dated("Mars/Olympus");
    expected.push(dateIn());
    expect(refused.applied, "a name the browser does not take").toBe(false);
    expect(refused.dates.length).toBe(1);
    expect(expected, "the server's own date").toContain(refused.dates[0]);

    // And after a name it did not take, the same browser takes the next one.
    expect((await dated(zoneAwayFromServer())).applied).toBe(true);
  });

  it("a page that draws no sheets, or not two pages, or refuses the scenario, is refused by name (a stand-in page)", async () => {
    // The site's own page draws two sheets for every scenario the server lets through, so these three refusals
    // are shown with a stand-in for the page: the same entry point, drawing something else.
    const pages: Record<string, string> = {
      none: "<script>window.captiveFit={open:function(){return true;}};</script>",
      three:
        "<style>@page{size:letter;margin:0}.sheet{break-after:page;height:5in}</style><div id='b'></div>" +
        "<script>window.captiveFit={open:function(){document.getElementById('b').innerHTML=" +
        '\'<div class="sheet">the first sheet</div><div class="sheet">the second sheet</div><p>and a strip that spills</p>\';' +
        "return true;}};</script>",
      refuses: "<script>window.captiveFit={open:function(){return false;}};</script>",
    };
    const expected: Record<string, string> = {
      none: "PDF_NO_SHEETS",
      three: "PDF_NOT_TWO_PAGES",
      refuses: "PDF_SCENARIO_REFUSED",
    };
    for (const [which, html] of Object.entries(pages)) {
      const standIn = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>stand-in</title></head><body>${html}</body></html>`);
      });
      await new Promise<void>((r) => standIn.listen(0, "127.0.0.1", () => r()));
      try {
        let caught: unknown;
        try {
          await renderPdf(browser, {
            origin: `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`,
            scenario: scenario(),
            contact: "captivefit@realtech.one",
            timeoutMs: 15_000,
          });
        } catch (e) {
          caught = e;
        }
        expect(caught, which).toBeInstanceOf(PdfError);
        expect((caught as PdfError).code, which).toBe(expected[which]);
      } finally {
        await new Promise<void>((r) => standIn.close(() => r()));
      }
    }
  });

  it("one browser makes the PDFs in turn; one more than may wait is refused by name", async () => {
    const service = createPdfService({
      origin: () => app.url,
      sandbox: false,
      queueMax: 1,
      timeLimitMs: 15_000,
    });
    try {
      expect(service.status()).toEqual({
        browser: "closed",
        inFlight: 0,
        launches: 0,
        glyphsMissing: null,
        glyphCrossCheck: null,
      });
      const s = scenario({ id: "sent", savedAt: "" });
      const jobs = [0, 1, 2].map(() => service.make(s, "captivefit@realtech.one"));
      expect(service.status().inFlight).toBe(2);
      const settled = await Promise.allSettled(jobs);
      expect(settled.map((j) => j.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
      const refused = (settled[2] as PromiseRejectedResult).reason as PdfError;
      expect(refused).toBeInstanceOf(PdfError);
      expect(refused.code).toBe("PDF_BUSY");
      for (const j of settled.slice(0, 2))
        expect((j as PromiseFulfilledResult<{ pages: number }>).value.pages).toBe(2);
      // One launch for both, and the marks were checked at that launch.
      await new Promise((r) => setTimeout(r, 50));
      expect(service.status()).toEqual({
        browser: "open",
        inFlight: 0,
        launches: 1,
        glyphsMissing: [],
        glyphCrossCheck: "agree",
      });
    } finally {
      await service.close();
    }
    expect(service.status().browser).toBe("closed");
  });

  // Linux only. It is a test of its own, so that it is announced by name where it is skipped and required to run
  // on CI (the announcing test is at the end of this file).
  it.skipIf(!ON_LINUX)(NO_MAIL_KEY, async () => {
    const service = createPdfService({
      origin: () => app.url,
      sandbox: false,
      queueMax: 1,
      timeLimitMs: 15_000,
    });
    try {
      const made = await service.make(scenario({ id: "sent", savedAt: "" }), "captivefit@realtech.one");
      expect(made.pages).toBe(2);
      expect(service.status().browser).toBe("open");
      // The environment of every process this one started whose command names the headless shell.
      const environments = readdirSync("/proc")
        .filter((d) => /^[0-9]+$/.test(d))
        .flatMap((pid) => {
          try {
            const command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
            return /headless_shell/.test(command) ? [readFileSync(`/proc/${pid}/environ`, "utf8")] : [];
          } catch {
            return [];
          }
        });
      expect(environments.length, "browser processes read").toBeGreaterThan(0);
      for (const environment of environments) {
        expect(environment).not.toContain(KEY_MARKER);
        expect(environment).not.toContain("RESEND_API_KEY");
      }
    } finally {
      await service.close();
    }
  });

  it("when the server is stopping: a PDF waiting for the browser is refused at once, by name; the one being made is finished; none is taken afterwards", async () => {
    const service = createPdfService({
      origin: () => app.url,
      sandbox: false,
      queueMax: 3,
      timeLimitMs: 15_000,
    });
    try {
      const s = scenario({ id: "sent", savedAt: "" });
      const jobs = [0, 1, 2].map(() => service.make(s, "captivefit@realtech.one"));
      const settled = Promise.allSettled(jobs);
      // A moment, so that the first has begun (its browser is starting) and the other two are waiting.
      await new Promise((r) => setTimeout(r, 30));
      const t0 = performance.now();
      service.stop();
      const waiting = await Promise.allSettled(jobs.slice(1));
      expect(performance.now() - t0, "refused at once, not after the first is made").toBeLessThan(300);
      for (const w of waiting) {
        expect(w.status).toBe("rejected");
        const reason = (w as PromiseRejectedResult).reason as PdfError;
        expect(reason).toBeInstanceOf(PdfError);
        expect(reason.code).toBe("PDF_STOPPING");
      }
      // The one being made goes on to its two pages.
      const first = (await settled)[0]!;
      expect(first.status).toBe("fulfilled");
      expect((first as PromiseFulfilledResult<{ pages: number }>).value.pages).toBe(2);
      // And nothing new is taken.
      let after: unknown;
      try {
        await service.make(s, "captivefit@realtech.one");
      } catch (e) {
        after = e;
      }
      expect(after).toBeInstanceOf(PdfError);
      expect((after as PdfError).code).toBe("PDF_STOPPING");
    } finally {
      await service.close();
    }
    expect(service.status().browser).toBe("closed");
  });

  it("at a stop's cut-off the browser is closed under a PDF still being made, which then fails", async () => {
    const service = createPdfService({
      origin: () => app.url,
      sandbox: false,
      queueMax: 1,
      timeLimitMs: 15_000,
    });
    try {
      const job = service.make(scenario({ id: "sent", savedAt: "" }), "captivefit@realtech.one").then(
        () => "made",
        () => "failed",
      );
      for (let i = 0; i < 300 && service.status().browser !== "open"; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(service.status().browser).toBe("open");
      await service.halt();
      expect(await job).toBe("failed");
      expect(service.status().browser).toBe("closed");
    } finally {
      await service.close();
    }
  });
});

// ---- the glyph check with the fonts chosen by the test, not by the machine ----
//
// The tests above depend on which fonts a machine happens to hold. These do not. On Linux Chromium finds its fonts
// through fontconfig, and FONTCONFIG_FILE can point it at a configuration that names the font folders to use and no
// others. So the host's fonts are put before the browser exactly: only Liberation, as on 16 November when the
// staging PDF printed the marks as empty boxes; then Liberation and DejaVu, as railpack.json installs them now.
// CI's machine has other fonts too (GNU Unifont among them), and they play no part here.
//
// These two tests need fontconfig and so run on Linux only. They never skip silently: on any other platform the
// first test below says so by name, and on CI it fails unless the platform is Linux; a font folder that is not
// there fails the test with a message naming the folder.

const LIBERATION = "/usr/share/fonts/truetype/liberation";
const DEJAVU = "/usr/share/fonts/truetype/dejavu";
const ONLY_LIBERATION =
  "on Linux, with only Liberation (the host's fonts on 16 November): both marks are reported missing";
const WITH_DEJAVU =
  "on Linux, with Liberation and DejaVu (the fonts railpack.json installs): neither mark is missing, and a noncharacter still is";

/** A browser that sees the fonts in `folders` and no others. Fails, naming the folder, if one is not there. */
async function browserWithFonts(folders: readonly string[]): Promise<Browser> {
  for (const folder of folders) {
    const fonts = existsSync(folder) ? readdirSync(folder).filter((f) => /\.(ttf|otf)$/i.test(f)) : [];
    if (!fonts.length)
      throw new Error(
        `the font folder ${folder} is missing or holds no font: this test needs fonts-liberation and ` +
          "fonts-dejavu-core installed (CI's browser step installs both)",
      );
  }
  const dir = mkdtempSync(path.join(tmpdir(), "captive-fit-fonts-"));
  const conf = path.join(dir, "fonts.conf");
  writeFileSync(
    conf,
    '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n' +
      folders.map((folder) => `  <dir>${folder}</dir>\n`).join("") +
      `  <cachedir>${path.join(dir, "cache")}</cachedir>\n</fontconfig>\n`,
  );
  // launchBrowser hands the browser FONTCONFIG_FILE from this process's environment, and little else.
  const before = process.env.FONTCONFIG_FILE;
  process.env.FONTCONFIG_FILE = conf;
  try {
    return await launchBrowser({ sandbox: false, timeoutMs: 30_000 });
  } finally {
    if (before === undefined) delete process.env.FONTCONFIG_FILE;
    else process.env.FONTCONFIG_FILE = before;
  }
}

describe("the glyph check with the fonts chosen by the test (Linux)", () => {
  it("the three Linux-only tests of this file run on Linux; on CI they must run, and where they do not run this says so", () => {
    if (!ON_LINUX)
      console.info(
        `SKIPPED on ${process.platform}, by name:\n  - ${ONLY_LIBERATION}\n  - ${WITH_DEJAVU}\n  - ${NO_MAIL_KEY}\n` +
          "The first two choose the browser's fonts through fontconfig, which Chromium uses on Linux only; the " +
          "third reads the browser's environment from /proc. CI runs all three.",
      );
    if (process.env.CI)
      expect(process.platform, "on CI the Linux-only tests must run, and they run on Linux only").toBe(
        "linux",
      );
  });

  it.skipIf(!ON_LINUX)(ONLY_LIBERATION, async () => {
    const browser = await browserWithFonts([LIBERATION]);
    try {
      // "A" is the control that has a glyph. (Not U+FFFD: with only Liberation it too is drawn as the missing box.)
      expect(await glyphCheck(browser, [0x2713, 0x2715, 0x0041])).toEqual({
        crossCheck: "agree",
        missing: [0x2713, 0x2715],
      });
      expect(await glyphsMissing(browser, [0x2713, 0x2715])).toEqual([0x2713, 0x2715]);
    } finally {
      await browser.close();
    }
  });

  it.skipIf(!ON_LINUX)(WITH_DEJAVU, async () => {
    const browser = await browserWithFonts([LIBERATION, DEJAVU]);
    try {
      expect(await glyphCheck(browser, [0x2713, 0x2715, 0x0041, 0xfffe])).toEqual({
        crossCheck: "agree",
        missing: [0xfffe],
      });
      expect(await glyphsMissing(browser, [0x2713, 0x2715])).toEqual([]);
    } finally {
      await browser.close();
    }
  });
});
