// POST /send-pdf, JSON in, JSON out. The page sends {to, scenario, contact}; the server checks all
// of it, makes the two-page PDF from the page itself, and sends it through the mail seam.
//
// The date: the page also sends `zone`, the name of the visitor's time zone, when
// its browser can name one. The checked name is handed to the PDF maker, which gives it to that PDF's browser
// context so the PDF carries the visitor's date, not the server's. It goes nowhere else: not to the page, not into
// the message, not into the log. A name the PDF browser does not take is not a refusal: the PDF is then dated in
// the server's own zone, as it is with no `zone` at all.
//
// The page reads the answer's status and its top-level "code", and says one of four things. So:
//   - 200                                  "Sent. Look for it from …"
//   - 429 RATE_LIMITED                     "Too many sends just now. Try again in a few minutes." Only the hourly
//                                          limit per network address answers this: a few minutes is true of nothing
//                                          else.
//   - INVALID_ADDRESS                      "That address was not accepted. Check it and try again."
//   - anything else                        "It could not be sent just now. Print or save it instead."
// Every refusal has a name of its own. The order: the switch, the content type, the body's size, JSON, the fields,
// the hourly limit, the two daily limits, the PDF, the mail.
//
// When the server is stopping (server/shutdown.ts): a send that arrives is refused, 503 SERVER_STOPPING; one
// waiting for the browser is refused the same way at once; the one whose PDF is being made may finish; and no
// message is handed to the mail service after the cut-off. A message already handed over is awaited: a send is
// never half-sent and never sent twice. Every count taken for a send refused as SERVER_STOPPING is given back,
// the hourly one too: the server's leaving is not charged to the visitor.
//
// The server stores nothing. One line is logged per request: the outcome's name and, for a send, two timings.
// No address, name, company, figure or field name is ever logged (a field's name can be the visitor's own text),
// and nor is anything the mail service says beyond its status and its own name for an error.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MailAdapter, ReportMessage } from "./adapters/types.ts";
import { sendJson } from "./http_json.ts";
import type { SendConfig } from "./config.ts";
import { REPORT_FILENAME, REPORT_SUBJECT, REPORT_TEXT } from "./mail_text.ts";
import { PdfError, type PdfErrorCode, type PdfService } from "./pdf_maker.ts";
import type { SendLimits } from "./send_limits.ts";
import { checkSendBody, SEND_BODY_LIMIT_BYTES, SendRefusal } from "./send_validate.ts";
import { visitorAddress } from "./visitor_address.ts";

export const SEND_PDF_PATH = "/send-pdf";

export interface SendPdfDeps {
  send: SendConfig;
  /** Outside a local environment: the visitor's address is the edge's X-Real-IP (server/visitor_address.ts). */
  behindEdge: boolean;
  mail: MailAdapter;
  pdf: PdfService;
  limits: SendLimits;
  log?: (line: string) => void;
  /** The route's part in a stop (server/shutdown.ts). Left out, the route never stops. */
  stopping?: SendStopping;
}

/** What the send route and the server's shutdown share: whether the server is stopping, and what is in flight. */
export interface SendStopping {
  /** True from the stop signal on: a send that arrives is refused. */
  readonly stopped: boolean;
  /** Begins the stop. No message is handed to the mail service later than `noNewMailAfterMs` from now. */
  begin(noNewMailAfterMs: number): void;
  /** Whether a message may still be handed to the mail service. */
  mailAllowed(): boolean;
  enter(): void;
  leave(): void;
  /** The sends in flight: taken up before the stop, and not yet answered. */
  inFlight(): number;
  /** Settles when no send is in flight. */
  idle(): Promise<void>;
}

export function createSendStopping(now: () => number = () => performance.now()): SendStopping {
  let stopped = false;
  let noMailAfter = Infinity;
  let inFlight = 0;
  let waiters: Array<() => void> = [];
  return {
    get stopped() {
      return stopped;
    },
    begin(noNewMailAfterMs) {
      if (stopped) return;
      stopped = true;
      noMailAfter = now() + noNewMailAfterMs;
    },
    mailAllowed: () => !stopped || now() <= noMailAfter,
    enter() {
      inFlight++;
    },
    leave() {
      inFlight--;
      if (inFlight === 0) {
        const settled = waiters;
        waiters = [];
        for (const resolve of settled) resolve();
      }
    },
    inFlight: () => inFlight,
    idle: () => (inFlight === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve))),
  };
}

/** Whether the route can send at all: its switch on, and a mail adapter that can deliver. */
export const sendPdfReady = (send: SendConfig, mail: MailAdapter): boolean =>
  send.enabled && mail.reports === "ready";

/** The status each PDF refusal answers: 422 where the scenario itself draws no two-page PDF, 503 otherwise. */
const PDF_STATUS: Record<PdfErrorCode, number> = {
  PDF_NO_SHEETS: 422,
  PDF_NOT_TWO_PAGES: 422,
  PDF_SCENARIO_REFUSED: 422,
  PDF_PAGE_NOT_LOADED: 503,
  PDF_SHEETS_NOT_READY: 503,
  PDF_TYPEFACE_NOT_LOADED: 503,
  PDF_GLYPH_MISSING: 503,
  PDF_GLYPH_CHECK_UNSURE: 503,
  PDF_TIME_LIMIT: 503,
  PDF_BUSY: 503,
  PDF_STOPPING: 503,
  PDF_BROWSER_FAILED: 503,
};

class BodyTooLarge extends Error {}

/** The body, up to the limit; past it the rest is drained unread and BodyTooLarge is thrown. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return reject(new BodyTooLarge());
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (over) {
        // Drained unread; a body that keeps coming is cut off.
        if (size > 64 * limit) req.destroy();
        return;
      }
      if (size > limit) {
        over = true;
        chunks.length = 0;
        return reject(new BodyTooLarge());
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

export function createSendPdf(
  deps: SendPdfDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const answer = (
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    more: { field?: string; headers?: Record<string, string> } = {},
  ): void => {
    log(`send-pdf: ${code} (${status})`);
    sendJson(
      res,
      status,
      { code, message, ...(more.field ? { field: more.field } : {}) },
      { "cache-control": "no-store", ...more.headers },
    );
  };

  const stopping = deps.stopping ?? createSendStopping();
  const refuseStopping = (res: ServerResponse): void =>
    answer(res, 503, "SERVER_STOPPING", "the server is stopping; nothing was sent");

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json") {
      req.resume();
      return answer(res, 415, "UNSUPPORTED_CONTENT_TYPE", "the body must be sent as application/json");
    }

    let raw: Buffer;
    try {
      raw = await readBody(req, SEND_BODY_LIMIT_BYTES);
    } catch (e) {
      if (e instanceof BodyTooLarge)
        return answer(res, 413, "BODY_TOO_LARGE", `the body must be at most ${SEND_BODY_LIMIT_BYTES} bytes`, {
          headers: { connection: "close" },
        });
      return answer(res, 400, "INVALID_BODY", "the body could not be read");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      return answer(res, 400, "INVALID_JSON", "the body is not JSON");
    }

    let checked;
    try {
      checked = checkSendBody(parsed);
    } catch (e) {
      if (e instanceof SendRefusal) return answer(res, e.status, e.code, e.message, { field: e.field });
      throw e;
    }

    const visitor = visitorAddress(req, deps.behindEdge).address;
    const admitted = deps.limits.takeAddress(visitor);
    if (!admitted.ok)
      return answer(res, 429, "RATE_LIMITED", "too many sends from this address in the last hour", {
        headers: { "retry-after": String(admitted.retryAfterSeconds) },
      });

    const reserved = deps.limits.reserveSend(checked.to);
    if (!reserved.ok)
      return reserved.limit === "recipient"
        ? answer(res, 503, "RECIPIENT_DAILY_LIMIT", "this address has been sent its PDFs for today")
        : answer(res, 503, "DAILY_LIMIT", "today's PDFs have all been sent");
    /** A send refused because the server is stopping: nothing was sent, and all three of its counts go back. */
    const stoppedBeforeSending = (): void => {
      reserved.release();
      deps.limits.giveBackAddress(visitor);
      refuseStopping(res);
    };

    const p0 = performance.now();
    let pdf: Buffer;
    try {
      pdf = (await deps.pdf.make(checked.scenario, checked.contact, checked.zone)).pdf;
    } catch (e) {
      // A PDF the scenario itself cannot draw is the scenario's fault whenever it happens; any other failure of
      // the PDF while the server is stopping is the stop (a PDF refused while it waited, or the browser closed).
      const ofTheScenario = e instanceof PdfError && PDF_STATUS[e.code] === 422;
      if (stopping.stopped && !ofTheScenario) return stoppedBeforeSending();
      // No message was handed to the mail service: the visitor's day is not used up by a failure of ours.
      reserved.release();
      if (e instanceof PdfError) return answer(res, PDF_STATUS[e.code], e.code, e.message);
      return answer(res, 500, "PDF_FAILED", "the PDF could not be made");
    }
    const pdfMs = Math.round(performance.now() - p0);
    // Past the cut-off of a stop, no message is handed to the mail service: the server may not live to hear its
    // answer, and a send must never be half-sent.
    if (!stopping.mailAllowed()) return stoppedBeforeSending();

    const message: ReportMessage = {
      from: deps.send.from,
      to: checked.to,
      bcc: deps.send.bcc,
      replyTo: deps.send.replyTo,
      subject: REPORT_SUBJECT,
      text: REPORT_TEXT,
      attachment: { filename: REPORT_FILENAME, contentType: "application/pdf", content: pdf },
    };
    const m0 = performance.now();
    const outcome = await deps.mail.sendReport(message);
    const mailMs = Math.round(performance.now() - m0);
    if (outcome.ok) {
      log(`send-pdf: SENT (200; pdf ${pdfMs} ms, mail ${mailMs} ms)`);
      return sendJson(res, 200, { ok: true }, { "cache-control": "no-store" });
    }
    const said = `the mail service answered ${outcome.status ?? "nothing"}${outcome.name ? `, ${outcome.name}` : ""}`;
    if (outcome.reason === "address refused") {
      reserved.release();
      log(`send-pdf: ${said}`);
      return answer(res, 400, "INVALID_ADDRESS", "the mail service did not accept that address");
    }
    if (outcome.reason === "not configured") {
      reserved.release();
      return answer(res, 503, "SEND_DISABLED", "emailing the PDF is not switched on here");
    }
    log(`send-pdf: ${said}`);
    if (outcome.reason === "quota")
      return answer(res, 503, "MAIL_QUOTA", "the mail service's quota for today is used up");
    return answer(res, 502, "MAIL_FAILED", "the mail service did not take the message");
  };

  return async (req, res) => {
    if (!sendPdfReady(deps.send, deps.mail))
      return answer(res, 503, "SEND_DISABLED", "emailing the PDF is not switched on here");
    // No count has been taken yet, so there is none to give back.
    if (stopping.stopped) {
      req.resume();
      return refuseStopping(res);
    }
    stopping.enter();
    try {
      await handle(req, res);
    } finally {
      stopping.leave();
    }
  };
}
