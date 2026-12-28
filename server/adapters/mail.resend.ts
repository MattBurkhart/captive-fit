// The mail service's adapter: Resend, over its HTTP API. One request per message, with
// no package of Resend's: POST https://api.resend.com/emails (its API reference, read 2026-11-12 and 2026-11-16).
//   - The key is read once, from RESEND_API_KEY, and goes nowhere but the Authorization header of that request. It
//     is never logged, never part of an error, and never handed to the browser that makes the PDF.
//   - The message is plain text with one attachment. No HTML, no tags, no tracking setting.
//   - One attempt, with a time limit. An Idempotency-Key of its own means that if the request is ever repeated by
//     the network it is still one email.
//   - A failure is reported by Resend's status and its own name for the error only. Its message is never kept: it
//     can hold the recipient's address.
// With no key the adapter is selected but "not configured": the send route then answers 503.
import { randomUUID } from "node:crypto";
import type { MailAdapter, ReportMessage, ReportOutcome } from "./types.ts";

export const RESEND_ENDPOINT = "https://api.resend.com/emails";
export const RESEND_TIME_LIMIT_MS = 10_000;

export interface ResendOptions {
  /** Tests point this at a local stand-in for Resend. */
  endpoint?: string;
  timeLimitMs?: number;
}

/** Resend's own name for an error, kept only if it looks like one of its names (letters and underscores). */
function errorName(body: unknown): string | null {
  const name = (body as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^[a-z_]{1,60}$/.test(name) ? name : null;
}

/**
 * Whether a validation error is about the recipient: Resend's message names the field at fault ("Invalid `to`
 * field…"). Only the field's name is looked for; the message is read here and kept nowhere.
 */
function aboutRecipient(body: unknown): boolean {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && /(`to`|"to"|'to'|\bto field\b)/i.test(message);
}

export function createResendMail(
  env: NodeJS.ProcessEnv = process.env,
  opts: ResendOptions = {},
): MailAdapter {
  const key = env.RESEND_API_KEY?.trim() ?? "";
  const endpoint = opts.endpoint ?? RESEND_ENDPOINT;
  const timeLimitMs = opts.timeLimitMs ?? RESEND_TIME_LIMIT_MS;
  return {
    seam: "mail",
    name: "resend",
    kind: "host",
    reports: key ? "ready" : "not configured",
    async sendReport(message: ReportMessage): Promise<ReportOutcome> {
      if (!key) return { ok: false, reason: "not configured", status: null, name: null };
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
          },
          body: JSON.stringify({
            from: message.from,
            to: [message.to],
            bcc: [message.bcc],
            reply_to: message.replyTo,
            subject: message.subject,
            text: message.text,
            attachments: [
              {
                filename: message.attachment.filename,
                content: message.attachment.content.toString("base64"),
              },
            ],
          }),
          signal: AbortSignal.timeout(timeLimitMs),
        });
      } catch (e) {
        const timedOut = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
        return { ok: false, reason: "failed", status: null, name: timedOut ? "time_limit" : "no_answer" };
      }
      if (response.ok) {
        await response.arrayBuffer().catch(() => undefined);
        return { ok: true };
      }
      const body: unknown = await response.json().catch(() => null);
      const name = errorName(body);
      const status = response.status;
      if (name === "daily_quota_exceeded" || name === "monthly_quota_exceeded")
        return { ok: false, reason: "quota", status, name };
      if ((status === 400 || status === 422) && name === "validation_error" && aboutRecipient(body))
        return { ok: false, reason: "address refused", status, name };
      return { ok: false, reason: "failed", status, name };
    },
  };
}
