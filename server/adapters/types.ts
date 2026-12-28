// The mail seam: outbound mail sits behind one interface, with the mail service's adapter and a local stand-in for
// it. Every test passes on the stand-in.

/** "none": ADAPTERS=none, no mail adapter; a call to it throws AdapterNotConfiguredError. */
export type AdapterKind = "stand-in" | "host" | "none";

export interface AdapterInfo {
  readonly seam: "mail";
  readonly name: string;
  readonly kind: AdapterKind;
}

/**
 * The emailed PDF. The server builds the whole message from its own settings and fixed text; nothing in it but `to`
 * and the PDF's figures comes from a request, and an adapter only delivers it.
 */
export interface ReportMessage {
  from: string;
  to: string;
  bcc: string;
  replyTo: string;
  subject: string;
  /** Plain text only: with no HTML there is nothing for open or click tracking to work on. */
  text: string;
  attachment: { filename: string; contentType: "application/pdf"; content: Buffer };
}

/**
 * What became of a report. A failure carries only the mail service's status and its own name for the error, never
 * its message, which can hold the recipient's address.
 */
export type ReportOutcome =
  | { ok: true }
  | {
      ok: false;
      reason: "address refused" | "quota" | "not configured" | "failed";
      status: number | null;
      name: string | null;
    };

export interface MailAdapter extends AdapterInfo {
  /** Whether sendReport can deliver: "not configured" with no adapter, or with no key for the mail service. */
  readonly reports: "ready" | "not configured";
  /** Delivers the emailed PDF. The stand-in writes it to the local mailbox file instead of sending anything. */
  sendReport(message: ReportMessage): Promise<ReportOutcome>;
}

/** The adapters the server runs with: one seam, mail. */
export interface Adapters {
  mail: MailAdapter;
}
