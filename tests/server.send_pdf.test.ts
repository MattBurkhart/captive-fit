// POST /send-pdf as a visitor's browser meets it: each refusal by name, each limit, one message to the visitor
// with Bcc and Reply-To from the server's settings, logs with no address and no figure. Only the hourly limit
// answers 429; the visitor's address is the edge's X-Real-IP and nothing a visitor writes chooses it;
// application/json is required.
// No browser runs here: the PDF maker is a stand-in, and the mail adapter records what it is handed. The route is
// tested on its own behind a bare listener; the real server is started three times only (switch
// off, switch on, and on with no key). The real browser, the real PDF and the
// mail stand-in's file are in tests-site/send_pdf.site.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADDRESS_CHECK_PATH, API_PATHS, startServer, type RunningApp } from "../server/index.ts";
import { ConfigError, readServerConfig, type SendConfig } from "../server/config.ts";
import { selectAdapters, StandInRefusedError } from "../server/adapters/index.ts";
import { AdapterNotConfiguredError } from "../server/adapters/none.ts";
import type { MailAdapter, ReportMessage, ReportOutcome } from "../server/adapters/types.ts";
import { REPO_ROOT } from "../server/repo_root.ts";
import { PAGE_FILE } from "../server/static.ts";
import {
  BROWSER_ENVIRONMENT_NAMES,
  browserEnvironment,
  PdfError,
  type PdfErrorCode,
  type PdfService,
  type RenderedPdf,
} from "../server/pdf_maker.ts";
import { createSendPdf, SEND_PDF_PATH, sendPdfReady } from "../server/send_pdf.ts";
import { SendLimits } from "../server/send_limits.ts";
import { REPORT_FILENAME, REPORT_SUBJECT, REPORT_TEXT } from "../server/mail_text.ts";
import { addressCheck, isPublicAddress, visitorAddress } from "../server/visitor_address.ts";

const FAKE_PDF = Buffer.from("%PDF-1.4 two pages\n");

const scenario = (): Record<string, unknown> => ({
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
});
const body = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  to: "owner@example.com",
  scenario: scenario(),
  contact: "captivefit@realtech.one",
  ...over,
});

/** A PDF maker that makes nothing: it records what it was asked and answers as the test says. */
function standInPdf() {
  const asked: Array<{ scenario: unknown; contact: string }> = [];
  /** The time zone each PDF was asked for in, in order; undefined where none was handed over. */
  const zones: Array<string | undefined> = [];
  const state: { fail: PdfErrorCode | "crash" | null } = { fail: null };
  const service: PdfService = {
    async make(s, contact, zone): Promise<RenderedPdf> {
      asked.push({ scenario: s, contact });
      zones.push(zone);
      if (state.fail === "crash") throw new Error("the browser went away");
      if (state.fail) throw new PdfError(state.fail, `stand-in ${state.fail}`);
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
  return { service, asked, zones, state };
}

/** A mail adapter that records the message and answers as the test says. */
function recordingMail(reports: "ready" | "not configured" = "ready") {
  const sent: ReportMessage[] = [];
  const state: { outcome: ReportOutcome } = { outcome: { ok: true } };
  const adapter: MailAdapter = {
    seam: "mail",
    name: "recording",
    kind: "host",
    reports,
    async sendReport(message) {
      sent.push(message);
      return state.outcome;
    },
  };
  return { adapter, sent, state };
}

const SEND: SendConfig = { ...readServerConfig({ NODE_ENV: "staging" }).send, enabled: true };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** The route alone behind a bare listener, as the server calls it for POST /send-pdf. */
async function bareRoute(
  over: {
    send?: Partial<SendConfig>;
    mail?: ReturnType<typeof recordingMail>;
    behindEdge?: boolean;
    limits?: Partial<SendConfig["limits"]>;
  } = {},
) {
  const pdf = standInPdf();
  const mail = over.mail ?? recordingMail();
  const logged: string[] = [];
  const send: SendConfig = { ...SEND, ...over.send, limits: { ...SEND.limits, ...over.limits } };
  const handle = createSendPdf({
    send,
    behindEdge: over.behindEdge ?? true,
    mail: mail.adapter,
    pdf: pdf.service,
    limits: new SendLimits(send.limits),
    log: (line) => logged.push(line),
  });
  const server = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${SEND_PDF_PATH}`;
  const post = (payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "203.0.113.7", ...headers },
      body: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  return { pdf, mail, logged, url, post };
}

const answerOf = async (
  r: Response,
): Promise<{ status: number; code?: string; field?: string; ok?: boolean }> => ({
  status: r.status,
  ...((await r.json()) as { code?: string; field?: string; ok?: boolean }),
});

describe("the settings of the send route", () => {
  it("the switch is off by default everywhere; the sender, reply and copy addresses and the browser's settings have defaults", () => {
    for (const NODE_ENV of ["", "test", "staging", "production"]) {
      const c = readServerConfig({ NODE_ENV });
      expect(c.send.enabled, NODE_ENV).toBe(false);
      expect(c.send).toMatchObject({
        from: "Captive Fit <reports@captivefit.realtech.one>",
        replyTo: "captivefit@realtech.one",
        bcc: "captivefit@realtech.one",
        pdf: { sandbox: true, queueMax: 4, timeLimitMs: 15_000 },
      });
    }
    const set = readServerConfig({
      NODE_ENV: "staging",
      SEND_PDF: "on",
      MAIL_FROM: "Reports <r@example.org>",
      MAIL_REPLY_TO: "reply@example.org",
      MAIL_BCC: "copy@example.org",
      SEND_LIMIT_PER_ADDRESS_PER_HOUR: "2",
      SEND_LIMIT_PER_RECIPIENT_PER_DAY: "1",
      SEND_LIMIT_TOTAL_PER_DAY: "9",
      PDF_BROWSER_SANDBOX: "off",
      PDF_QUEUE_MAX: "2",
      PDF_TIME_LIMIT_MS: "9000",
    }).send;
    expect(set).toEqual({
      enabled: true,
      from: "Reports <r@example.org>",
      replyTo: "reply@example.org",
      bcc: "copy@example.org",
      limits: { perAddressPerHour: 2, perRecipientPerDay: 1, totalPerDay: 9 },
      pdf: { sandbox: false, queueMax: 2, timeLimitMs: 9000 },
    });
  });

  it("an invalid value is refused by name, never defaulted; a limit cannot be switched off", () => {
    const bad: Array<[string, string]> = [
      ["SEND_PDF", "yes"],
      ["PDF_BROWSER_SANDBOX", "maybe"],
      ["MAIL_FROM", "Captive Fit"],
      ["MAIL_FROM", "Captive Fit <not-an-address>"],
      ["MAIL_REPLY_TO", "Name <reply@example.org>"],
      ["MAIL_BCC", "a@example.org, b@example.org"],
      ["SEND_LIMIT_PER_ADDRESS_PER_HOUR", "0"],
      ["SEND_LIMIT_PER_RECIPIENT_PER_DAY", "0"],
      ["SEND_LIMIT_TOTAL_PER_DAY", "many"],
      ["PDF_QUEUE_MAX", "0"],
      ["PDF_TIME_LIMIT_MS", "30000"],
    ];
    for (const [name, value] of bad) {
      let caught: unknown;
      try {
        readServerConfig({ NODE_ENV: "staging", [name]: value });
      } catch (e) {
        caught = e;
      }
      expect(caught, `${name}=${value}`).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).variable).toBe(name);
      expect((caught as ConfigError).message).toContain(`${name} must be`);
    }
  });

  it("locally the page is served by the server only when the switch is on", () => {
    expect(readServerConfig({}).serveWeb).toBe(false);
    expect(readServerConfig({ SEND_PDF: "on" }).serveWeb).toBe(true);
    expect(readServerConfig({ NODE_ENV: "test", SEND_PDF: "on" }).serveWeb).toBe(true);
    expect(readServerConfig({ NODE_ENV: "staging" }).serveWeb).toBe(true);
  });
});

describe("the mail seam", () => {
  it("MAIL_ADAPTER=resend puts the mail service's adapter in the mail seam; with no key it cannot deliver", async () => {
    const none = selectAdapters({ NODE_ENV: "staging", ADAPTERS: "none" });
    expect(none.mail).toMatchObject({ kind: "none", reports: "not configured" });
    await expect(async () => none.mail.sendReport({} as ReportMessage)).rejects.toThrow(
      AdapterNotConfiguredError,
    );

    const noKey = selectAdapters({ NODE_ENV: "staging", ADAPTERS: "none", MAIL_ADAPTER: "resend" });
    expect(Object.values(noKey).map((a) => [a.seam, a.kind])).toEqual([["mail", "host"]]);
    expect(noKey.mail).toMatchObject({ name: "resend", reports: "not configured" });
    expect(await noKey.mail.sendReport({} as ReportMessage)).toEqual({
      ok: false,
      reason: "not configured",
      status: null,
      name: null,
    });

    const keyed = selectAdapters({
      NODE_ENV: "production",
      ADAPTERS: "none",
      MAIL_ADAPTER: "resend",
      RESEND_API_KEY: "re_test_not_a_real_key",
    });
    expect(keyed.mail).toMatchObject({ name: "resend", kind: "host", reports: "ready" });
    // The key is nowhere on the adapter that /health or a log could show.
    expect(JSON.stringify(keyed.mail)).not.toContain("re_test_not_a_real_key");
  });

  it("an unknown MAIL_ADAPTER is refused by name, and a mail stand-in is still refused outside a local environment", () => {
    expect(() => selectAdapters({ NODE_ENV: "staging", ADAPTERS: "none", MAIL_ADAPTER: "smtp" })).toThrow(
      'MAIL_ADAPTER must be "resend" or unset (got "smtp")',
    );
    for (const NODE_ENV of ["staging", "production"]) {
      expect(() => selectAdapters({ NODE_ENV, ADAPTERS: "local" })).toThrow(StandInRefusedError);
      // With the mail service's adapter in the seam no stand-in is left, so there is nothing to refuse.
      expect(selectAdapters({ NODE_ENV, ADAPTERS: "local", MAIL_ADAPTER: "resend" }).mail.kind).toBe("host");
    }
  });
});

describe("the route's switch", () => {
  it("off, or no mail adapter that can deliver, is 503 SEND_DISABLED before anything is read", async () => {
    expect(sendPdfReady(SEND, recordingMail().adapter)).toBe(true);
    expect(sendPdfReady({ ...SEND, enabled: false }, recordingMail().adapter)).toBe(false);
    expect(sendPdfReady(SEND, recordingMail("not configured").adapter)).toBe(false);
    for (const over of [{ send: { enabled: false } }, { mail: recordingMail("not configured") }]) {
      const r = await bareRoute(over);
      expect(await answerOf(await r.post(body()))).toMatchObject({ status: 503, code: "SEND_DISABLED" });
      expect(await answerOf(await r.post("not json", { "content-type": "text/plain" }))).toMatchObject({
        status: 503,
        code: "SEND_DISABLED",
      });
      expect(r.pdf.asked).toEqual([]);
      expect(r.mail.sent).toEqual([]);
    }
  });
});

describe("what arrives is checked, and refused by name", () => {
  it("a content type other than application/json is 415 UNSUPPORTED_CONTENT_TYPE", async () => {
    const r = await bareRoute();
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      "",
    ]) {
      const res = await fetch(r.url, {
        method: "POST",
        headers: type ? { "content-type": type } : {},
        body: type ? JSON.stringify(body()) : new Uint8Array(Buffer.from(JSON.stringify(body()))),
      });
      expect(await answerOf(res), type || "(none)").toMatchObject({
        status: 415,
        code: "UNSUPPORTED_CONTENT_TYPE",
      });
    }
    // With a charset it is still JSON.
    expect((await r.post(body(), { "content-type": "application/json; charset=utf-8" })).status).toBe(200);
    expect(r.pdf.asked.length).toBe(1);
  });

  it("a body over 16 KB is 413 BODY_TOO_LARGE, and one of exactly 16 KB is read", async () => {
    const r = await bareRoute();
    const big = await r.post(JSON.stringify(body({ contact: "c".repeat(17_000) })));
    expect(await answerOf(big)).toMatchObject({ status: 413, code: "BODY_TOO_LARGE" });
    expect(r.pdf.asked).toEqual([]);
    // Padded with spaces to the limit exactly: read, and then refused only for what it holds.
    const text = JSON.stringify(body({ contact: "c".repeat(121) }));
    const atLimit = await r.post(text + " ".repeat(16_384 - Buffer.byteLength(text)));
    expect(await answerOf(atLimit)).toMatchObject({ status: 400, code: "INVALID_CONTACT" });
  });

  it("what is not JSON is 400 INVALID_JSON; a wrong field is refused by name with the field", async () => {
    const r = await bareRoute();
    expect(await answerOf(await r.post("{not json"))).toMatchObject({ status: 400, code: "INVALID_JSON" });
    expect(await answerOf(await r.post("[]"))).toMatchObject({ status: 400, code: "INVALID_BODY" });
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [body({ subject: "x" }), "UNEXPECTED_FIELD", "subject"],
      [body({ to: "not-an-address" }), "INVALID_ADDRESS", "to"],
      [body({ scenario: { ...scenario(), prem: 0 } }), "INVALID_SCENARIO", "scenario.prem"],
      [body({ scenario: { ...scenario(), extra: 1 } }), "INVALID_SCENARIO", "scenario.extra"],
      [body({ contact: 7 }), "INVALID_CONTACT", "contact"],
    ];
    for (const [payload, code, field] of cases)
      expect(await answerOf(await r.post(payload))).toMatchObject({ status: 400, code, field });
    const missing = body();
    delete missing.contact;
    expect(await answerOf(await r.post(missing))).toMatchObject({
      status: 400,
      code: "MISSING_FIELD",
      field: "contact",
    });
    // None of these reached the PDF maker or the mail, and none used up a limit.
    expect(r.pdf.asked).toEqual([]);
    expect(r.mail.sent).toEqual([]);
    for (let i = 0; i < 5; i++) expect((await r.post(body({ to: `r${i}@example.com` }))).status).toBe(200);
  });
});

describe("a send", () => {
  it("is one message: to the visitor, from, Bcc and Reply-To from the server's settings, fixed text, the PDF attached", async () => {
    const r = await bareRoute();
    const res = await r.post(body());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true });
    expect(r.mail.sent.length).toBe(1);
    const m = r.mail.sent[0]!;
    expect(m).toEqual({
      from: "Captive Fit <reports@captivefit.realtech.one>",
      to: "owner@example.com",
      bcc: "captivefit@realtech.one",
      replyTo: "captivefit@realtech.one",
      subject: REPORT_SUBJECT,
      text: REPORT_TEXT,
      attachment: { filename: REPORT_FILENAME, contentType: "application/pdf", content: FAKE_PDF },
    });
    // The page was handed the checked fields only: id and savedAt are not the request's.
    expect(r.pdf.asked).toEqual([
      {
        contact: "captivefit@realtech.one",
        scenario: { ...scenario(), id: "sent", savedAt: "" },
      },
    ]);
  });

  it("nothing in the request can choose the sender, the copy address, the reply address, the subject or the text", async () => {
    const r = await bareRoute({
      send: { from: "Reports <r@example.org>", bcc: "copy@example.org", replyTo: "reply@example.org" },
    });
    // The contact is printed on the PDF and goes nowhere else.
    expect((await r.post(body({ contact: "attacker@example.net" }))).status).toBe(200);
    const m = r.mail.sent[0]!;
    expect(m.from).toBe("Reports <r@example.org>");
    expect(m.bcc).toBe("copy@example.org");
    expect(m.replyTo).toBe("reply@example.org");
    expect(m.subject).toBe(REPORT_SUBJECT);
    expect(m.text).toBe(REPORT_TEXT);
    expect(JSON.stringify({ ...m, attachment: null })).not.toContain("attacker@example.net");
    for (const leaked of ["Jordan", "Lone Star", "1000", "2500"]) {
      expect(m.subject).not.toContain(leaked);
      expect(m.text).not.toContain(leaked);
    }
  });

  it("the log of a send, and of a refusal, holds no address, name, company, figure or field", async () => {
    const r = await bareRoute();
    // The send carries the name of the visitor's time zone, as the page sends it: the log must not hold that
    // either.
    await r.post(body({ zone: "America/Chicago" }));
    await r.post(body({ scenario: { ...scenario(), "visitor@example.net": 1 } }));
    await r.post(body({ to: "someone at example" }));
    r.mail.state.outcome = { ok: false, reason: "failed", status: 500, name: "application_error" };
    await r.post(body({ to: "second@example.com" }));
    expect(r.logged.length).toBe(5);
    expect(r.logged[0]).toMatch(/^send-pdf: SENT \(200; pdf \d+ ms, mail \d+ ms\)$/);
    expect(r.logged.slice(1)).toEqual([
      "send-pdf: INVALID_SCENARIO (400)",
      "send-pdf: INVALID_ADDRESS (400)",
      "send-pdf: the mail service answered 500, application_error",
      "send-pdf: MAIL_FAILED (502)",
    ]);
    const all = r.logged.join("\n");
    for (const leaked of [
      "owner@example.com",
      "second@example.com",
      "visitor@example.net",
      "someone",
      "captivefit@realtech.one",
      "Jordan",
      "Lone Star",
      "1000",
      "2500",
      "TX",
      "scenario.",
      "203.0.113.7",
      "America/Chicago",
      "Chicago",
      "America",
    ])
      expect(all, leaked).not.toContain(leaked);
    expect(r.pdf.zones[0]).toBe("America/Chicago");
  });
});

// The PDF maker here is a stand-in that records what it is
// handed; what the real browser does with a name is in tests-site/send_pdf.site.test.ts.
describe("the visitor's time zone", () => {
  it("three fields or four: with no zone the PDF maker is handed none, exactly as before", async () => {
    const r = await bareRoute();
    expect(await answerOf(await r.post(body()))).toEqual({ status: 200, ok: true });
    expect(r.pdf.zones).toEqual([undefined]);
  });

  it("a zone reaches the PDF maker and nothing else: the page's scenario, the message and the log are what they are without it", async () => {
    const r = await bareRoute();
    expect(await answerOf(await r.post(body()))).toEqual({ status: 200, ok: true });
    expect(await answerOf(await r.post(body({ zone: "Pacific/Kiritimati" })))).toEqual({
      status: 200,
      ok: true,
    });
    expect(r.pdf.zones).toEqual([undefined, "Pacific/Kiritimati"]);
    // What is handed on for the page (the scenario and the contact) is the same with the zone as without.
    expect(r.pdf.asked[1]).toEqual(r.pdf.asked[0]);
    expect(Object.keys(r.pdf.asked[1]!.scenario as object).sort()).toEqual(
      ["company", "comfort", "home", "id", "name", "paid", "prem", "savedAt", "seq", "upkeep"].sort(),
    );
    // The message is the same message.
    expect(r.mail.sent.length).toBe(2);
    expect(r.mail.sent[1]).toEqual(r.mail.sent[0]);
    // And the log is the same two lines.
    expect(r.logged.length).toBe(2);
    for (const line of r.logged) expect(line).toMatch(/^send-pdf: SENT \(200; pdf \d+ ms, mail \d+ ms\)$/);
    const everywhereElse = JSON.stringify([r.pdf.asked, r.mail.sent, r.logged]);
    for (const leaked of ["Kiritimati", "Pacific"]) expect(everywhereElse, leaked).not.toContain(leaked);
  });

  it("a well-formed name that is no zone is not refused: the route hands it on, and the PDF browser decides", async () => {
    const r = await bareRoute();
    expect(await answerOf(await r.post(body({ zone: "Mars/Olympus" })))).toEqual({ status: 200, ok: true });
    expect(r.pdf.zones).toEqual(["Mars/Olympus"]);
    expect(r.mail.sent.length).toBe(1);
  });

  it("a malformed zone is 400 INVALID_ZONE naming the field: no PDF, no message, no limit used, and the value is in no answer and no log", async () => {
    const r = await bareRoute({ limits: { perAddressPerHour: 1, perRecipientPerDay: 1, totalPerDay: 1 } });
    const bad: unknown[] = ["", "America/Chicago ", "z".repeat(65), 7, null, "Secret<Zone>"];
    for (const zone of bad) {
      const res = await r.post(body({ zone }));
      const text = await res.text();
      expect(res.status, JSON.stringify(zone)).toBe(400);
      expect(JSON.parse(text)).toEqual({
        code: "INVALID_ZONE",
        message: "zone must be a time zone's name: 1 to 64 characters from A-Z, a-z, 0-9, _, +, / and -",
        field: "zone",
      });
      expect(text).not.toContain("Secret");
    }
    expect(r.pdf.asked).toEqual([]);
    expect(r.mail.sent).toEqual([]);
    expect(r.logged).toEqual(bad.map(() => "send-pdf: INVALID_ZONE (400)"));
    // With every limit at one, a send still goes: none of those refusals used one up.
    expect((await r.post(body({ zone: "America/Chicago" }))).status).toBe(200);
    expect(r.mail.sent.length).toBe(1);
  });

  it("any other fifth field is still refused by name, with a zone beside it", async () => {
    const r = await bareRoute();
    expect(await answerOf(await r.post(body({ zone: "America/Chicago", subject: "x" })))).toMatchObject({
      status: 400,
      code: "UNEXPECTED_FIELD",
      field: "subject",
    });
    expect(await answerOf(await r.post(body({ zone: "America/Chicago", timezone: "x" })))).toMatchObject({
      status: 400,
      code: "UNEXPECTED_FIELD",
      field: "timezone",
    });
    expect(r.pdf.asked).toEqual([]);
  });
});

describe("the limits (only the hourly limit says wait a few minutes)", () => {
  it("per network address: the sixth send in an hour is 429 RATE_LIMITED with Retry-After", async () => {
    const r = await bareRoute();
    for (let i = 0; i < 5; i++) expect((await r.post(body({ to: `r${i}@example.com` }))).status).toBe(200);
    const sixth = await r.post(body({ to: "r6@example.com" }));
    expect(await answerOf(sixth)).toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThan(3500);
    expect(r.mail.sent.length).toBe(5);
    expect(r.pdf.asked.length).toBe(5);
  });

  it("the visitor's address is the edge's X-Real-IP: another visitor is counted apart, and X-Forwarded-For chooses nothing", async () => {
    const r = await bareRoute();
    for (let i = 0; i < 5; i++)
      expect(
        (await r.post(body({ to: `r${i}@example.com` }), { "x-forwarded-for": `198.51.100.${i}` })).status,
        `send ${i + 1}`,
      ).toBe(200);
    // The same visitor, writing whatever they like in X-Forwarded-For, is still the same visitor.
    for (const forged of ["198.51.100.99", "1.2.3.4, 5.6.7.8", "203.0.113.200"])
      expect(
        (await r.post(body({ to: "x@example.com" }), { "x-forwarded-for": forged })).status,
        forged,
      ).toBe(429);
    // Another visitor, as the edge names them, is not held back by the first.
    expect((await r.post(body({ to: "y@example.com" }), { "x-real-ip": "203.0.113.8" })).status).toBe(200);
  });

  it("locally there is no edge: X-Real-IP is the visitor's own to write, and is not believed", async () => {
    const r = await bareRoute({ behindEdge: false });
    for (let i = 0; i < 5; i++)
      expect(
        (await r.post(body({ to: `r${i}@example.com` }), { "x-real-ip": `203.0.113.${i}` })).status,
      ).toBe(200);
    expect((await r.post(body({ to: "x@example.com" }), { "x-real-ip": "203.0.113.99" })).status).toBe(429);
  });

  it("per recipient: the fourth send in a day is 503 RECIPIENT_DAILY_LIMIT, not a 429", async () => {
    const r = await bareRoute({ limits: { perAddressPerHour: 100 } });
    for (let i = 0; i < 3; i++) expect((await r.post(body())).status).toBe(200);
    expect(await answerOf(await r.post(body({ to: "OWNER@example.com" })))).toMatchObject({
      status: 503,
      code: "RECIPIENT_DAILY_LIMIT",
    });
    expect((await r.post(body({ to: "other@example.com" }))).status).toBe(200);
    expect(r.mail.sent.length).toBe(4);
  });

  it("in all: the send past the day's total is 503 DAILY_LIMIT, not a 429", async () => {
    const r = await bareRoute({ limits: { perAddressPerHour: 100, totalPerDay: 2 } });
    expect((await r.post(body({ to: "a@example.com" }))).status).toBe(200);
    expect((await r.post(body({ to: "b@example.com" }))).status).toBe(200);
    expect(await answerOf(await r.post(body({ to: "c@example.com" })))).toMatchObject({
      status: 503,
      code: "DAILY_LIMIT",
    });
    expect(r.mail.sent.length).toBe(2);
    expect(r.pdf.asked.length).toBe(2);
  });
});

describe("a PDF that cannot be made is refused by name, and nothing is sent", () => {
  it("each refusal of the PDF maker has its own name and status; the day's count is given back", async () => {
    const r = await bareRoute({ limits: { perAddressPerHour: 100, perRecipientPerDay: 1, totalPerDay: 1 } });
    const cases: Array<[PdfErrorCode | "crash", number, string]> = [
      ["PDF_NO_SHEETS", 422, "PDF_NO_SHEETS"],
      ["PDF_NOT_TWO_PAGES", 422, "PDF_NOT_TWO_PAGES"],
      ["PDF_SCENARIO_REFUSED", 422, "PDF_SCENARIO_REFUSED"],
      ["PDF_TYPEFACE_NOT_LOADED", 503, "PDF_TYPEFACE_NOT_LOADED"],
      ["PDF_GLYPH_MISSING", 503, "PDF_GLYPH_MISSING"],
      // Where the glyph check cannot tell, the send is refused too, by a name of its own (never a 429).
      ["PDF_GLYPH_CHECK_UNSURE", 503, "PDF_GLYPH_CHECK_UNSURE"],
      ["PDF_BUSY", 503, "PDF_BUSY"],
      // The PDF maker's own word for "the server is stopping". With a stop under way the route answers
      // SERVER_STOPPING and gives every count back (tests/server.shutdown.test.ts); here no stop is under way.
      ["PDF_STOPPING", 503, "PDF_STOPPING"],
      ["PDF_TIME_LIMIT", 503, "PDF_TIME_LIMIT"],
      ["PDF_BROWSER_FAILED", 503, "PDF_BROWSER_FAILED"],
      ["PDF_PAGE_NOT_LOADED", 503, "PDF_PAGE_NOT_LOADED"],
      ["PDF_SHEETS_NOT_READY", 503, "PDF_SHEETS_NOT_READY"],
      ["crash", 500, "PDF_FAILED"],
    ];
    for (const [fail, status, code] of cases) {
      r.pdf.state.fail = fail;
      expect(await answerOf(await r.post(body())), code).toMatchObject({ status, code });
    }
    expect(r.mail.sent).toEqual([]);
    // With a limit of one a day for the recipient and in all, the send still goes: no failure used it up.
    r.pdf.state.fail = null;
    expect((await r.post(body())).status).toBe(200);
    expect(r.mail.sent.length).toBe(1);
  });
});

describe("what the mail service answers", () => {
  it("an address it refuses is INVALID_ADDRESS; its quota is 503 MAIL_QUOTA; any other failure is 502 MAIL_FAILED", async () => {
    const r = await bareRoute({ limits: { perAddressPerHour: 100, perRecipientPerDay: 100 } });
    const cases: Array<[ReportOutcome, number, string]> = [
      [
        { ok: false, reason: "address refused", status: 422, name: "validation_error" },
        400,
        "INVALID_ADDRESS",
      ],
      [{ ok: false, reason: "quota", status: 429, name: "daily_quota_exceeded" }, 503, "MAIL_QUOTA"],
      [{ ok: false, reason: "failed", status: 429, name: "rate_limit_exceeded" }, 502, "MAIL_FAILED"],
      [{ ok: false, reason: "failed", status: null, name: "time_limit" }, 502, "MAIL_FAILED"],
      [{ ok: false, reason: "not configured", status: null, name: null }, 503, "SEND_DISABLED"],
    ];
    for (const [outcome, status, code] of cases) {
      r.mail.state.outcome = outcome;
      const res = await answerOf(await r.post(body()));
      expect(res, code).toMatchObject({ status, code });
      // Never the "wait a few minutes" answer: that is the hourly limit's alone.
      expect(res.status).not.toBe(429);
    }
  });
});

describe("the visitor's address behind the host's edge", () => {
  const req = (headers: Record<string, string | string[]>, remoteAddress = "100.64.0.9") =>
    ({ headers, socket: { remoteAddress } }) as unknown as http.IncomingMessage;

  it("is X-Real-IP when it holds exactly one valid address, and the socket's otherwise; X-Forwarded-For is never read", () => {
    expect(visitorAddress(req({ "x-real-ip": "203.0.113.7" }), true)).toEqual({
      address: "203.0.113.7",
      from: "x-real-ip",
    });
    expect(visitorAddress(req({ "x-real-ip": "2001:DB8::1" }), true)).toEqual({
      address: "2001:db8::1",
      from: "x-real-ip",
    });
    expect(
      visitorAddress(req({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "1.2.3.4, 5.6.7.8" }), true)
        .address,
    ).toBe("203.0.113.7");
    const unbelieved: Array<Record<string, string | string[]>> = [
      {},
      { "x-forwarded-for": "1.2.3.4" },
      { "x-real-ip": "" },
      { "x-real-ip": "not an address" },
      { "x-real-ip": "203.0.113.7, 1.2.3.4" },
      { "x-real-ip": ["203.0.113.7", "1.2.3.4"] },
    ];
    for (const headers of unbelieved)
      expect(visitorAddress(req(headers), true), JSON.stringify(headers)).toEqual({
        address: "100.64.0.9",
        from: "socket",
      });
  });

  it("locally the socket's address is used whatever the headers say", () => {
    expect(visitorAddress(req({ "x-real-ip": "203.0.113.7" }, "127.0.0.1"), false)).toEqual({
      address: "127.0.0.1",
      from: "socket",
    });
  });

  it("knows a public address from a private, loopback, link-local or carrier-shared one", () => {
    for (const ip of ["203.0.113.7", "8.8.8.8", "100.63.0.1", "100.128.0.1", "172.32.0.1", "2001:db8::1"])
      expect(isPublicAddress(ip), ip).toBe(true);
    for (const ip of [
      "10.1.2.3",
      "127.0.0.1",
      "100.64.0.9",
      "100.127.255.255",
      "169.254.1.1",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "::1",
      "fd12::1",
      "fe80::1",
      "::ffff:10.0.0.1",
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
    expect(isPublicAddress("::ffff:203.0.113.7")).toBe(true);
    expect(isPublicAddress("not an address")).toBeNull();
  });

  it("the check for the host answers yes or no and never an address", () => {
    // As the edge is said to behave: it overwrites what the caller wrote.
    const overwritten = addressCheck(
      req({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7, 100.64.0.3" }),
      true,
      "198.51.100.99",
    );
    expect(overwritten).toEqual({
      chosen: "x-real-ip",
      xRealIp: { present: true, valid: true, public: true, equalsProbe: false },
      xForwardedFor: {
        entries: 2,
        firstEqualsXRealIp: true,
        lastEqualsXRealIp: false,
        anyEqualsProbe: false,
      },
      socket: { public: false },
    });
    // As it would look if a caller's own header came through: the check says so.
    const passedThrough = addressCheck(
      req({ "x-real-ip": "198.51.100.99", "x-forwarded-for": "198.51.100.99" }),
      true,
      "198.51.100.99",
    );
    expect(passedThrough.xRealIp.equalsProbe).toBe(true);
    expect(passedThrough.xForwardedFor.anyEqualsProbe).toBe(true);
    for (const answer of [overwritten, passedThrough]) {
      const text = JSON.stringify(answer);
      for (const address of ["203.0.113.7", "100.64.0.3", "100.64.0.9", "198.51.100.99"])
        expect(text).not.toContain(address);
    }
    expect(addressCheck(req({}), true, null)).toEqual({
      chosen: "socket",
      xRealIp: { present: false, valid: false, public: null, equalsProbe: null },
      xForwardedFor: { entries: 0, firstEqualsXRealIp: null, lastEqualsXRealIp: null, anyEqualsProbe: null },
      socket: { public: false },
    });
  });
});

describe("the browser's environment (the sandbox being off: what stands in for it)", () => {
  it("is a short list of names: the mail key, and every other secret, stays out of the browser's process", () => {
    const given = browserEnvironment({
      PATH: "/usr/bin",
      HOME: "/root",
      TZ: "UTC",
      LANG: "C.UTF-8",
      RESEND_API_KEY: "re_test_not_a_real_key",
      DATABASE_URL: "postgres://user:password@host/db",
      NODE_ENV: "staging",
      SEND_PDF: "on",
      RAILWAY_TOKEN: "t",
    });
    expect(given).toEqual({ PATH: "/usr/bin", HOME: "/root", TZ: "UTC", LANG: "C.UTF-8" });
    expect(
      BROWSER_ENVIRONMENT_NAMES.some((name) => /KEY|TOKEN|SECRET|PASSWORD|DATABASE|RESEND/i.test(name)),
    ).toBe(false);
    expect(browserEnvironment({})).toEqual({});
  });
});

// ---- the real server: three starts ----

function tempBuild(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "captive-fit-send-"));
  copyFileSync(path.join(REPO_ROOT, "public", PAGE_FILE), path.join(dir, PAGE_FILE));
  return dir;
}

async function start(
  env: Record<string, string>,
  mail?: MailAdapter,
): Promise<{ app: RunningApp; logged: string[] }> {
  const logged: string[] = [];
  const all = { NODE_ENV: "staging", ADAPTERS: "none", ...env };
  const app = await startServer({
    port: 0,
    webDir: tempBuild(),
    env: all,
    adapters: mail ? { mail } : undefined,
    pdfService: standInPdf().service,
    sendLog: (line) => logged.push(line),
  });
  closers.push(() => app.close());
  return { app, logged };
}

const post = (app: RunningApp, payload: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(app.url + SEND_PDF_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "203.0.113.7", ...headers },
    body: JSON.stringify(payload),
  });

describe("the server with SEND_PDF off (the default)", () => {
  it("POST /send-pdf is 503 SEND_DISABLED, which the page answers with 'Print or save it instead'; no address check is there", async () => {
    const { app } = await start({});
    expect(API_PATHS.has(SEND_PDF_PATH)).toBe(true);
    const r = await post(app, body());
    expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await answerOf(r)).toMatchObject({ status: 503, code: "SEND_DISABLED" });
    // The route is the API's: a GET of it is the API's 404, not the page.
    const get = await fetch(app.url + SEND_PDF_PATH);
    expect(get.status).toBe(404);
    expect(get.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const health = (await (await fetch(`${app.url}/health`)).json()) as { sendPdf: { route: string } };
    expect(health.sendPdf).toEqual({
      route: "off",
      browser: "closed",
      inFlight: 0,
      launches: 0,
      glyphsMissing: null,
      glyphCrossCheck: null,
    });
    // The address check exists only with PDF_PROOF on: here it is the page, like any other path.
    expect((await fetch(app.url + ADDRESS_CHECK_PATH)).headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
  });
});

describe("the server with SEND_PDF on", () => {
  it("with Resend selected and no key, the route is still 503 SEND_DISABLED", async () => {
    const { app } = await start({ SEND_PDF: "on", MAIL_ADAPTER: "resend" });
    expect(app.adapters.mail).toMatchObject({ name: "resend", reports: "not configured" });
    expect(await answerOf(await post(app, body()))).toMatchObject({ status: 503, code: "SEND_DISABLED" });
  });

  it("the route sends; its limit counts the visitor the edge names; the address check answers on staging with PDF_PROOF on", async () => {
    const mail = recordingMail();
    const { app, logged } = await start({ SEND_PDF: "on", PDF_PROOF: "on" }, mail.adapter);
    const health = (await (await fetch(`${app.url}/health`)).json()) as { sendPdf: { route: string } };
    expect(health.sendPdf.route).toBe("on");

    expect(await answerOf(await post(app, body()))).toEqual({ status: 200, ok: true });
    expect(mail.sent.length).toBe(1);
    expect(mail.sent[0]).toMatchObject({ to: "owner@example.com", bcc: "captivefit@realtech.one" });
    expect(await answerOf(await post(app, body({ html: "<p>x</p>" })))).toMatchObject({
      status: 400,
      code: "UNEXPECTED_FIELD",
      field: "html",
    });
    // Four more from the same visitor, then the hourly limit; a forged X-Forwarded-For changes nothing.
    for (let i = 0; i < 4; i++) expect((await post(app, body({ to: `r${i}@example.com` }))).status).toBe(200);
    expect(
      await answerOf(await post(app, body({ to: "x@example.com" }), { "x-forwarded-for": "198.51.100.99" })),
    ).toMatchObject({ status: 429, code: "RATE_LIMITED" });
    expect((await post(app, body({ to: "y@example.com" }), { "x-real-ip": "203.0.113.8" })).status).toBe(200);
    expect(logged.filter((l) => l.startsWith("send-pdf: SENT")).length).toBe(6);

    // The address check, as it is asked on staging: yes-or-no answers and no address.
    const check = await fetch(`${app.url}${ADDRESS_CHECK_PATH}?probe=198.51.100.99`, {
      headers: { "x-real-ip": "203.0.113.7", "x-forwarded-for": "203.0.113.7" },
    });
    expect(check.status).toBe(200);
    const answer = await check.text();
    expect(JSON.parse(answer)).toMatchObject({
      chosen: "x-real-ip",
      xRealIp: { present: true, valid: true, public: true, equalsProbe: false },
      xForwardedFor: { entries: 1, firstEqualsXRealIp: true, anyEqualsProbe: false },
    });
    expect(answer).not.toContain("203.0.113");
    expect(answer).not.toContain("198.51.100");
    expect(answer).not.toContain("127.0.0.1");
  });
});

describe("the real start command", () => {
  it("an invalid MAIL_FROM fails at start-up with a plain message", () => {
    const run = spawnSync(process.execPath, ["server/index.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: "test", PORT: "0", MAIL_FROM: "nobody" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr.trim()).toBe(
      'refused to start: MAIL_FROM must be an email address, or "Name <address>" (got "nobody")',
    );
  });
});
