// The server's own shutdown (server/shutdown.ts) and the send route's part in it
// (server/send_pdf.ts). The rules, each tested here with stand-ins, a short bound and a recorded exit code:
//   - a send that arrives after the stop signal is refused by name, SERVER_STOPPING, and nothing is made or sent;
//   - a send waiting for the browser at the signal is refused at once, by the same name;
//   - the send whose PDF is being made may finish: one message, 200;
//   - past the cut-off no message is handed to the mail service: refused by name, nothing sent;
//   - a message already handed to the mail service is awaited: exactly one message, 200. Never half, never twice;
//   - every count taken for a send refused as SERVER_STOPPING is given back, the hourly one too;
//   - the exit code is 0 when nothing is left in flight, 1 when the bound forces it, and 128 plus the signal's
//     number on a second signal.
// No browser and no real signal: the real process and real signals are in
// tests-site/shutdown.site.test.ts, against the built site.
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { readServerConfig, type SendConfig } from "../server/config.ts";
import type { MailAdapter, ReportMessage, ReportOutcome } from "../server/adapters/types.ts";
import { RESEND_TIME_LIMIT_MS } from "../server/adapters/mail.resend.ts";
import { PdfError, type PdfErrorCode, type PdfService, type RenderedPdf } from "../server/pdf_maker.ts";
import { createSendPdf, createSendStopping, SEND_PDF_PATH } from "../server/send_pdf.ts";
import { SendLimits } from "../server/send_limits.ts";
import {
  createShutdown,
  exitCodeOfSignal,
  SHUTDOWN_BOUND_MS,
  SHUTDOWN_NO_NEW_MAIL_AFTER_MS,
  STOP_SIGNALS,
  type StopSignal,
} from "../server/shutdown.ts";

const FAKE_PDF = Buffer.from("%PDF-1.4 two pages\n");
const MADE: RenderedPdf = {
  pdf: FAKE_PDF,
  pages: 2,
  fonts: { loaded: [], notLoaded: [] },
  sheetCharacters: 3000,
};
const SEND: SendConfig = { ...readServerConfig({ NODE_ENV: "staging" }).send, enabled: true };
/** Short, so a test of the cut-off or the bound takes a fraction of a second. */
const CUT_OFF_MS = 250;
const BOUND_MS = 700;

const body = (to: string): string =>
  JSON.stringify({
    to,
    scenario: {
      id: "s1",
      savedAt: "",
      name: "Jordan Lee",
      company: "Lone Star Fuel",
      home: "TX",
      prem: 1000,
      comfort: 2500,
      upkeep: 75,
      paid: { GL: 60, WC: 50, Property: 75 },
      seq: ["typical", "typical", "bad", "typical", "typical"],
    },
    contact: "captivefit@realtech.one",
  });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * A PDF maker the test drives: each PDF asked for stays unmade until the test finishes it. The first is "being
 * made" and the rest are "waiting": stop() refuses the waiting ones at once, as the real one does; halt() closes
 * the browser under the one being made, which then fails.
 */
function drivenPdf(over: { haltDoesNothing?: boolean } = {}) {
  const jobs: Array<{ resolve(v: RenderedPdf): void; reject(e: Error): void }> = [];
  const calls = { asked: 0, stop: 0, halt: 0, close: 0 };
  let stopped = false;
  const service: PdfService = {
    make() {
      if (stopped) return Promise.reject(new PdfError("PDF_STOPPING", "the server is stopping"));
      calls.asked++;
      return new Promise<RenderedPdf>((resolve, reject) => jobs.push({ resolve, reject }));
    },
    status: () => ({
      browser: "open",
      inFlight: jobs.length,
      launches: 1,
      glyphsMissing: [],
      glyphCrossCheck: "agree",
    }),
    stop() {
      stopped = true;
      calls.stop++;
      for (const waiting of jobs.splice(1))
        waiting.reject(new PdfError("PDF_STOPPING", "the server is stopping"));
    },
    async halt() {
      stopped = true;
      calls.halt++;
      if (!over.haltDoesNothing)
        for (const j of jobs.splice(0)) j.reject(new Error("the browser was closed"));
    },
    async close() {
      calls.close++;
    },
  };
  return {
    service,
    calls,
    finish: () => jobs.shift()!.resolve(MADE),
    fail: (code: PdfErrorCode) => jobs.shift()!.reject(new PdfError(code, `driven ${code}`)),
    making: () => jobs.length,
  };
}

/** A mail adapter the test drives: a message handed over stays unanswered until the test answers it. */
function drivenMail(over: { answerAtOnce?: boolean } = {}) {
  const sent: ReportMessage[] = [];
  const pending: Array<(o: ReportOutcome) => void> = [];
  const adapter: MailAdapter = {
    seam: "mail",
    name: "driven",
    kind: "host",
    reports: "ready",
    sendReport(message) {
      sent.push(message);
      if (over.answerAtOnce) return Promise.resolve({ ok: true });
      return new Promise<ReportOutcome>((resolve) => pending.push(resolve));
    },
  };
  return {
    adapter,
    sent,
    answer: (o: ReportOutcome = { ok: true }) => pending.shift()!(o),
    waiting: () => pending.length,
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** The route behind a listener, with a shutdown over it. `ownListener`: the shutdown closes that same listener. */
async function rig(
  over: {
    pdf?: ReturnType<typeof drivenPdf>;
    mail?: ReturnType<typeof drivenMail>;
    ownListener?: boolean;
  } = {},
) {
  const pdf = over.pdf ?? drivenPdf();
  const mail = over.mail ?? drivenMail({ answerAtOnce: true });
  const limits = new SendLimits(SEND.limits);
  const sending = createSendStopping();
  const logged: string[] = [];
  const handle = createSendPdf({
    send: SEND,
    behindEdge: true,
    mail: mail.adapter,
    pdf: pdf.service,
    limits,
    log: (line) => logged.push(line),
    stopping: sending,
  });
  const listener = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", () => r()));
  // Unless the test is about the listener itself, the shutdown is given another, idle server to close: a request
  // can then still arrive after the signal, as one already on its way does.
  const other = http.createServer();
  closers.push(
    () =>
      new Promise<void>((r) => {
        listener.closeAllConnections();
        listener.close(() => r());
      }),
  );
  const exits: number[] = [];
  const shutdown = createShutdown({
    server: over.ownListener ? listener : other,
    sending,
    pdf: pdf.service,
    exit: (code) => exits.push(code),
    log: (line) => logged.push(line),
    boundMs: BOUND_MS,
    noNewMailAfterMs: CUT_OFF_MS,
  });
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}${SEND_PDF_PATH}`;
  const post = (
    to: string,
    address = "203.0.113.7",
  ): Promise<{ status: number; code?: string; ok?: boolean }> =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": address },
      body: body(to),
    }).then(async (r) => ({ status: r.status, ...((await r.json()) as { code?: string; ok?: boolean }) }));
  /** Waits until the route has taken a send as far as the PDF maker or the mail adapter. */
  const until = async (ready: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !ready(); i++) await sleep(5);
    if (!ready()) throw new Error("the send did not get that far");
  };
  return { pdf, mail, limits, sending, logged, exits, shutdown, post, until, url };
}

const NOTHING_COUNTED = { addresses: 0, recipients: 0, sentToday: 0 };

describe("the bound and the signals", () => {
  it("the bound is 20 s, no message is handed over after 10 s, and the mail call's own 10 s fits between them", () => {
    expect(SHUTDOWN_BOUND_MS).toBe(20_000);
    expect(SHUTDOWN_NO_NEW_MAIL_AFTER_MS).toBe(10_000);
    expect(SHUTDOWN_NO_NEW_MAIL_AFTER_MS + RESEND_TIME_LIMIT_MS).toBeLessThanOrEqual(SHUTDOWN_BOUND_MS);
    expect(STOP_SIGNALS).toEqual(["SIGTERM", "SIGINT", "SIGHUP"]);
  });

  it("a second signal's exit code is 128 plus the signal's number", () => {
    expect(exitCodeOfSignal("SIGTERM")).toBe(143);
    expect(exitCodeOfSignal("SIGINT")).toBe(130);
    expect(exitCodeOfSignal("SIGHUP")).toBe(129);
  });
});

describe("with nothing in flight", () => {
  it("the first signal stops the PDF maker, closes the browser and exits 0, whichever signal it is", async () => {
    for (const signal of STOP_SIGNALS) {
      const r = await rig();
      r.shutdown.begin(signal);
      expect(r.shutdown.begun).toBe(true);
      await r.until(() => r.exits.length > 0);
      expect(r.exits, signal).toEqual([0]);
      expect(r.pdf.calls).toMatchObject({ stop: 1, close: 1, halt: 0 });
      expect(r.logged).toEqual([
        `stopping on ${signal}: no new connections or sends; 0 send(s) in flight; exits within 1 s`,
        "stopped: nothing left in flight",
      ]);
    }
  });

  it("the server stops accepting connections", async () => {
    const r = await rig({ ownListener: true });
    const knock = (): Promise<Response> =>
      fetch(r.url, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
    // Before the signal the listener answers (here a refusal by name, which needs no PDF).
    expect((await knock()).status).toBe(415);
    r.shutdown.begin("SIGTERM");
    await r.until(() => r.exits.length > 0);
    // After it, a new connection is not accepted at all.
    await expect(knock()).rejects.toThrow();
    expect(r.exits).toEqual([0]);
  });
});

describe("a send that arrives after the signal", () => {
  it("is refused by name, 503 SERVER_STOPPING; nothing is made, sent or counted", async () => {
    const r = await rig();
    r.shutdown.begin("SIGTERM");
    expect(await r.post("owner@example.com")).toMatchObject({ status: 503, code: "SERVER_STOPPING" });
    expect(r.pdf.calls.asked).toBe(0);
    expect(r.mail.sent).toEqual([]);
    expect(r.limits.size()).toEqual(NOTHING_COUNTED);
    expect(r.logged).toContain("send-pdf: SERVER_STOPPING (503)");
  });
});

describe("a send in flight at the signal", () => {
  it("whose PDF is being made may finish: one message, 200, and then the server exits 0", async () => {
    const r = await rig();
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    r.shutdown.begin("SIGTERM");
    await sleep(40);
    // Nothing exits while the send is in flight.
    expect(r.exits).toEqual([]);
    r.pdf.finish();
    expect(await answer).toEqual({ status: 200, ok: true });
    expect(r.mail.sent.length).toBe(1);
    await r.until(() => r.exits.length > 0);
    expect(r.exits).toEqual([0]);
    expect(r.pdf.calls).toMatchObject({ stop: 1, close: 1, halt: 0 });
    // A send that went keeps its counts.
    expect(r.limits.size()).toEqual({ addresses: 1, recipients: 1, sentToday: 1 });
  });

  it("whose PDF is not made by the cut-off is refused by name: the browser is closed under it, nothing is sent, every count is given back", async () => {
    const r = await rig();
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    expect(r.limits.size()).toEqual({ addresses: 1, recipients: 1, sentToday: 1 });
    const t0 = performance.now();
    r.shutdown.begin("SIGTERM");
    expect(await answer).toMatchObject({ status: 503, code: "SERVER_STOPPING" });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(CUT_OFF_MS - 20);
    expect(r.pdf.calls.halt).toBe(1);
    expect(r.mail.sent).toEqual([]);
    // The hourly count per address as well as the two daily ones.
    expect(r.limits.size()).toEqual(NOTHING_COUNTED);
    await r.until(() => r.exits.length > 0);
    expect(r.exits).toEqual([0]);
  });

  it("whose PDF is made only after the cut-off is still not handed to the mail service", async () => {
    // The browser's closing is made to do nothing here, so the PDF arrives late instead of failing.
    const r = await rig({ pdf: drivenPdf({ haltDoesNothing: true }) });
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    r.shutdown.begin("SIGINT");
    await sleep(CUT_OFF_MS + 60);
    r.pdf.finish();
    expect(await answer).toMatchObject({ status: 503, code: "SERVER_STOPPING" });
    expect(r.mail.sent).toEqual([]);
    expect(r.limits.size()).toEqual(NOTHING_COUNTED);
  });

  it("whose message is already with the mail service is awaited, past the cut-off: exactly one message, 200", async () => {
    const r = await rig({ mail: drivenMail() });
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    r.pdf.finish();
    await r.until(() => r.mail.waiting() === 1);
    r.shutdown.begin("SIGTERM");
    await sleep(CUT_OFF_MS + 60);
    // The cut-off has passed and the browser is closed; the message that was handed over is still awaited.
    expect(r.exits).toEqual([]);
    expect(r.mail.sent.length).toBe(1);
    r.mail.answer({ ok: true });
    expect(await answer).toEqual({ status: 200, ok: true });
    // Never half-sent (the visitor is told what happened to the one message), never sent twice.
    expect(r.mail.sent.length).toBe(1);
    await r.until(() => r.exits.length > 0);
    expect(r.exits).toEqual([0]);
    expect(r.limits.size()).toEqual({ addresses: 1, recipients: 1, sentToday: 1 });
  });

  it("that is waiting for the browser is refused at once, by name, with its counts given back; the one being made goes on", async () => {
    const r = await rig();
    const first = r.post("first@example.com", "203.0.113.7");
    await r.until(() => r.pdf.making() === 1);
    const second = r.post("second@example.com", "203.0.113.8");
    await r.until(() => r.pdf.making() === 2);
    expect(r.limits.size()).toEqual({ addresses: 2, recipients: 2, sentToday: 2 });
    const t0 = performance.now();
    r.shutdown.begin("SIGTERM");
    expect(await second).toMatchObject({ status: 503, code: "SERVER_STOPPING" });
    // At once: well before the cut-off, and while the first is still being made.
    expect(performance.now() - t0).toBeLessThan(CUT_OFF_MS - 50);
    expect(r.limits.size()).toEqual({ addresses: 1, recipients: 1, sentToday: 1 });
    r.pdf.finish();
    expect(await first).toEqual({ status: 200, ok: true });
    expect(r.mail.sent.map((m) => m.to)).toEqual(["first@example.com"]);
    await r.until(() => r.exits.length > 0);
    expect(r.exits).toEqual([0]);
  });

  it("a PDF the scenario itself cannot draw is still refused by its own name, not as the stop", async () => {
    const r = await rig();
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    r.shutdown.begin("SIGTERM");
    // The page drew no sheets for this scenario: that is the scenario's doing whenever it happens.
    r.pdf.fail("PDF_NO_SHEETS");
    expect(await answer).toMatchObject({ status: 422, code: "PDF_NO_SHEETS" });
    expect(r.mail.sent).toEqual([]);
    // As for any PDF that could not be made: the two daily counts go back, the hourly one stays.
    expect(r.limits.size()).toEqual({ addresses: 1, recipients: 0, sentToday: 0 });
    await r.until(() => r.exits.length > 0);
    expect(r.exits).toEqual([0]);
  });
});

describe("the bound, and a second signal", () => {
  it("the bound forces the exit, code 1, when a message is still with the mail service; nothing exits twice", async () => {
    const r = await rig({ mail: drivenMail() });
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    r.pdf.finish();
    await r.until(() => r.mail.waiting() === 1);
    const t0 = performance.now();
    r.shutdown.begin("SIGTERM");
    await r.until(() => r.exits.length > 0);
    expect(r.exits).toEqual([1]);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(BOUND_MS - 20);
    expect(r.logged).toContain("stopping: the bound has passed with work still in flight; exiting");
    // In the real process nothing runs after the exit. Here the test lets the mail answer afterwards: no second exit.
    r.mail.answer({ ok: true });
    await answer;
    await sleep(30);
    expect(r.exits).toEqual([1]);
    expect(r.mail.sent.length).toBe(1);
  });

  it("a second signal exits at once with 128 plus its number, whatever is in flight", async () => {
    const cases: Array<[StopSignal, StopSignal, number]> = [
      ["SIGTERM", "SIGTERM", 143],
      ["SIGTERM", "SIGINT", 130],
      ["SIGINT", "SIGINT", 130],
      ["SIGHUP", "SIGHUP", 129],
    ];
    for (const [first, second, code] of cases) {
      const r = await rig({ mail: drivenMail() });
      const answer = r.post("owner@example.com");
      await r.until(() => r.pdf.making() === 1);
      r.shutdown.begin(first);
      expect(r.exits).toEqual([]);
      r.shutdown.begin(second);
      expect(r.exits, `${first} then ${second}`).toEqual([code]);
      expect(r.logged).toContain(`stopping: a second signal (${second}); exiting at once`);
      r.pdf.finish();
      await r.until(() => r.mail.waiting() === 1);
      r.mail.answer();
      await answer;
    }
  });
});

describe("what the shutdown logs", () => {
  it("is the signal, a count and the bound: no address, name or figure", async () => {
    const r = await rig();
    const answer = r.post("owner@example.com");
    await r.until(() => r.pdf.making() === 1);
    r.shutdown.begin("SIGTERM");
    r.pdf.finish();
    await answer;
    await r.until(() => r.exits.length > 0);
    expect(r.logged[0]).toBe(
      "stopping on SIGTERM: no new connections or sends; 1 send(s) in flight; exits within 1 s",
    );
    const all = r.logged.join("\n");
    for (const leaked of ["owner@example.com", "Jordan", "Lone Star", "2500", "203.0.113.7", "captivefit@"])
      expect(all, leaked).not.toContain(leaked);
  });
});

describe("the pieces the shutdown is built from", () => {
  it("the hourly count per address can be given back, one send at a time", () => {
    const limits = new SendLimits({ perAddressPerHour: 2, perRecipientPerDay: 3, totalPerDay: 40 });
    expect(limits.takeAddress("203.0.113.7").ok).toBe(true);
    expect(limits.takeAddress("203.0.113.7").ok).toBe(true);
    expect(limits.takeAddress("203.0.113.7").ok).toBe(false);
    limits.giveBackAddress("203.0.113.7");
    expect(limits.takeAddress("203.0.113.7").ok).toBe(true);
    expect(limits.takeAddress("203.0.113.7").ok).toBe(false);
    limits.giveBackAddress("203.0.113.7");
    limits.giveBackAddress("203.0.113.7");
    expect(limits.size().addresses).toBe(0);
    // Giving back what was never taken does nothing, and never goes below nothing.
    limits.giveBackAddress("203.0.113.7");
    limits.giveBackAddress("198.51.100.1");
    expect(limits.size().addresses).toBe(0);
    expect(limits.takeAddress("203.0.113.7").ok).toBe(true);
    expect(limits.takeAddress("203.0.113.7").ok).toBe(true);
    expect(limits.takeAddress("203.0.113.7").ok).toBe(false);
  });

  it("the route's stopping state: stopped from the signal on, mail allowed until the cut-off, idle when nothing is in flight", async () => {
    const clock = { t: 1000 };
    const s = createSendStopping(() => clock.t);
    expect(s.stopped).toBe(false);
    expect(s.mailAllowed()).toBe(true);
    await s.idle();
    s.enter();
    s.enter();
    expect(s.inFlight()).toBe(2);
    let idle = false;
    void s.idle().then(() => (idle = true));
    s.begin(500);
    expect(s.stopped).toBe(true);
    clock.t = 1500;
    expect(s.mailAllowed()).toBe(true);
    clock.t = 1501;
    expect(s.mailAllowed()).toBe(false);
    // A second begin does not move the cut-off.
    s.begin(10_000);
    expect(s.mailAllowed()).toBe(false);
    s.leave();
    await sleep(5);
    expect(idle).toBe(false);
    s.leave();
    await sleep(5);
    expect(idle).toBe(true);
    expect(s.inFlight()).toBe(0);
  });
});
