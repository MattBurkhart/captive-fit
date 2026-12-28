// Stand-in mail: each emailed PDF is appended to a local mailbox file (one JSON line); nothing is sent. The line
// holds the whole message as it would have gone, with the PDF in base64. Local only: the server refuses to start
// with a stand-in outside a local environment.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { MailAdapter, ReportMessage, ReportOutcome } from "./types.ts";

export function createLocalMail(mailboxFile: string): MailAdapter {
  const append = (line: Record<string, unknown>): void => {
    mkdirSync(path.dirname(mailboxFile), { recursive: true });
    appendFileSync(mailboxFile, JSON.stringify({ at: new Date().toISOString(), ...line }) + "\n");
  };
  return {
    seam: "mail",
    name: `local mailbox file (${mailboxFile})`,
    kind: "stand-in",
    reports: "ready",
    async sendReport(message: ReportMessage): Promise<ReportOutcome> {
      append({
        kind: "report",
        from: message.from,
        to: message.to,
        bcc: message.bcc,
        replyTo: message.replyTo,
        subject: message.subject,
        text: message.text,
        attachment: {
          filename: message.attachment.filename,
          contentType: message.attachment.contentType,
          bytes: message.attachment.content.length,
          base64: message.attachment.content.toString("base64"),
        },
      });
      return { ok: true };
    },
  };
}
