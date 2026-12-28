// The Resend adapter (server/adapters/mail.resend.ts) against a local stand-in for Resend's API. What it
// sends: one POST, the key in the Authorization header and nowhere else, plain text, one attachment, Bcc and
// Reply-To, no HTML and no tracking setting. What it reports: Resend's status and its own name for an error, never
// its message. Nothing here reaches Resend, and the key is a made-up one. No browser.
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createResendMail, RESEND_ENDPOINT } from "../server/adapters/mail.resend.ts";
import type { ReportMessage } from "../server/adapters/types.ts";
import { REPORT_FILENAME, REPORT_SUBJECT, REPORT_TEXT } from "../server/mail_text.ts";

const KEY = "re_test_made_up_key_0123456789";
const PDF = Buffer.from("%PDF-1.4 two pages\n");

const message = (): ReportMessage => ({
  from: "Captive Fit <reports@captivefit.realtech.one>",
  to: "owner@example.com",
  bcc: "captivefit@realtech.one",
  replyTo: "captivefit@realtech.one",
  subject: REPORT_SUBJECT,
  text: REPORT_TEXT,
  attachment: { filename: REPORT_FILENAME, contentType: "application/pdf", content: PDF },
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** A stand-in for Resend: it records each request and answers as the test says. */
async function standInResend(answer: { status: number; body: unknown; delayMs?: number }) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      setTimeout(() => {
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
      }, answer.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { seen, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/emails` };
}

describe("what the adapter sends", () => {
  it("goes to Resend's own address by default", () => {
    expect(RESEND_ENDPOINT).toBe("https://api.resend.com/emails");
  });

  it("is one POST: the key as a bearer token, the message as plain text with the PDF attached, and nothing else", async () => {
    const resend = await standInResend({ status: 200, body: { id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" } });
    const mail = createResendMail({ RESEND_API_KEY: KEY }, { endpoint: resend.endpoint });
    expect(mail).toMatchObject({ seam: "mail", name: "resend", kind: "host", reports: "ready" });
    expect(await mail.sendReport(message())).toEqual({ ok: true });

    expect(resend.seen.length).toBe(1);
    const req = resend.seen[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/emails");
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(req.body)).toEqual({
      from: "Captive Fit <reports@captivefit.realtech.one>",
      to: ["owner@example.com"],
      bcc: ["captivefit@realtech.one"],
      reply_to: "captivefit@realtech.one",
      subject: REPORT_SUBJECT,
      text: REPORT_TEXT,
      attachments: [{ filename: REPORT_FILENAME, content: PDF.toString("base64") }],
    });
    // The key is in the header only.
    expect(req.body).not.toContain(KEY);
  });

  it("each send has an idempotency key of its own", async () => {
    const resend = await standInResend({ status: 200, body: { id: "x" } });
    const mail = createResendMail({ RESEND_API_KEY: KEY }, { endpoint: resend.endpoint });
    await mail.sendReport(message());
    await mail.sendReport(message());
    const keys = resend.seen.map((s) => s.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(2);
  });

  it("with no key it sends nothing and says it is not configured", async () => {
    const resend = await standInResend({ status: 200, body: { id: "x" } });
    for (const env of [{}, { RESEND_API_KEY: "" }, { RESEND_API_KEY: "   " }]) {
      const mail = createResendMail(env, { endpoint: resend.endpoint });
      expect(mail.reports).toBe("not configured");
      expect(await mail.sendReport(message())).toEqual({
        ok: false,
        reason: "not configured",
        status: null,
        name: null,
      });
    }
    expect(resend.seen).toEqual([]);
  });
});

describe("what the adapter reports of a failure", () => {
  const cases: Array<[string, number, unknown, { reason: string; status: number; name: string | null }]> = [
    [
      "an address Resend refuses",
      422,
      {
        statusCode: 422,
        name: "validation_error",
        message: "Invalid `to` field. The email address needs to follow the `email@example.com` format.",
      },
      { reason: "address refused", status: 422, name: "validation_error" },
    ],
    [
      "the same, answered with 400",
      400,
      { statusCode: 400, name: "validation_error", message: "Invalid `to` field." },
      { reason: "address refused", status: 400, name: "validation_error" },
    ],
    [
      "a validation error about the sender is not the visitor's address",
      403,
      {
        statusCode: 403,
        name: "validation_error",
        message: "The captivefit.realtech.one domain is not verified.",
      },
      { reason: "failed", status: 403, name: "validation_error" },
    ],
    [
      "a validation error about another field",
      422,
      {
        statusCode: 422,
        name: "validation_error",
        message: "Invalid `from` field. The email address needs to follow the format.",
      },
      { reason: "failed", status: 422, name: "validation_error" },
    ],
    [
      "the day's quota",
      429,
      {
        statusCode: 429,
        name: "daily_quota_exceeded",
        message: "You have reached your daily email sending quota.",
      },
      { reason: "quota", status: 429, name: "daily_quota_exceeded" },
    ],
    [
      "the month's quota",
      429,
      { statusCode: 429, name: "monthly_quota_exceeded", message: "quota" },
      { reason: "quota", status: 429, name: "monthly_quota_exceeded" },
    ],
    [
      "too many requests a second",
      429,
      { statusCode: 429, name: "rate_limit_exceeded", message: "Too many requests." },
      { reason: "failed", status: 429, name: "rate_limit_exceeded" },
    ],
    [
      "a key that is not accepted",
      401,
      { statusCode: 401, name: "validation_error", message: "API key is invalid" },
      { reason: "failed", status: 401, name: "validation_error" },
    ],
    [
      "an error of Resend's own",
      500,
      { statusCode: 500, name: "application_error", message: "An unexpected error occurred." },
      { reason: "failed", status: 500, name: "application_error" },
    ],
    [
      "an answer that is not JSON",
      502,
      "<html>bad gateway</html>",
      { reason: "failed", status: 502, name: null },
    ],
    [
      "a name that is not one of Resend's kind is not kept",
      500,
      { name: "owner@example.com was rejected", message: "x" },
      { reason: "failed", status: 500, name: null },
    ],
  ];

  it.each(cases)("%s", async (_what, status, body, expected) => {
    const resend = await standInResend({ status, body });
    const mail = createResendMail({ RESEND_API_KEY: KEY }, { endpoint: resend.endpoint });
    const outcome = await mail.sendReport(message());
    expect(outcome).toEqual({ ok: false, ...expected });
    // Never Resend's message, the address or the key.
    const text = JSON.stringify(outcome);
    for (const leaked of ["owner@example.com", "Invalid", "quota.", "needs to follow", KEY])
      expect(text).not.toContain(leaked);
  });

  it("no answer within the time limit is a failure by name, and one attempt only", async () => {
    const resend = await standInResend({ status: 200, body: { id: "late" }, delayMs: 1500 });
    const mail = createResendMail({ RESEND_API_KEY: KEY }, { endpoint: resend.endpoint, timeLimitMs: 200 });
    expect(await mail.sendReport(message())).toEqual({
      ok: false,
      reason: "failed",
      status: null,
      name: "time_limit",
    });
    expect(resend.seen.length).toBe(1);
  });

  it("no server at all is a failure by name", async () => {
    const mail = createResendMail({ RESEND_API_KEY: KEY }, { endpoint: "http://127.0.0.1:9/emails" });
    expect(await mail.sendReport(message())).toEqual({
      ok: false,
      reason: "failed",
      status: null,
      name: "no_answer",
    });
  });
});
