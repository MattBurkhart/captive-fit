// The server's settings from the environment. Every variable the server reads is listed in
// .env.example with its default. An invalid value fails at start-up with a plain message naming the variable; it is
// never quietly replaced by the default.
import { environmentOf, isLocalEnvironment, type Environment } from "./adapters/index.ts";

export class ConfigError extends Error {
  readonly code = "CONFIG_INVALID";
  readonly variable: string;
  constructor(variable: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.variable = variable;
  }
}

export interface ServerConfig {
  environment: Environment;
  port: number;
  host: string;
  /**
   * The built page is served from this origin outside a local environment, and locally too when SEND_PDF is on,
   * since the send route's browser opens the page from this server.
   */
  serveWeb: boolean;
  /**
   * The PDF proof: GET /pdf-proof.pdf runs the headless-browser proof when it is asked for (server/pdf_proof.ts). Off
   * by default everywhere, and "on" is accepted on staging only: production refuses to
   * start with it, and so does a local environment, where the site's own page is not served. Nothing runs at
   * start-up either way.
   */
  pdfProof: boolean;
  /** POST /send-pdf, emailing the PDF (server/send_pdf.ts). */
  send: SendConfig;
}

/** The settings of POST /send-pdf. None of them is ever taken from a request. */
export interface SendConfig {
  /** SEND_PDF: the route's one switch. Off: the route answers 503 SEND_DISABLED. Default off everywhere. */
  enabled: boolean;
  /** The sender, as `Name <address>` or an address. */
  from: string;
  /** Where a reply goes. */
  replyTo: string;
  /** Where a copy of every PDF goes. */
  bcc: string;
  limits: {
    /** Sends an hour per network address (the only limit that answers 429). */
    perAddressPerHour: number;
    /** Sends a day per recipient. */
    perRecipientPerDay: number;
    /** Sends a day in all (the UTC day, as the mail service counts). */
    totalPerDay: number;
  };
  pdf: {
    /** PDF_BROWSER_SANDBOX: Chromium's own sandbox, one fixed choice; never tried both ways. */
    sandbox: boolean;
    /** PDFs that may wait for the one browser. */
    queueMax: number;
    /** One PDF's time limit, in milliseconds. */
    timeLimitMs: number;
  };
}

export const DEFAULT_PORT = 8787;
/** The defaults of POST /send-pdf. The sender and the reply address are the page's own. */
export const DEFAULT_MAIL_FROM = "Captive Fit <reports@captivefit.realtech.one>";
export const DEFAULT_MAIL_REPLY_TO = "captivefit@realtech.one";
export const DEFAULT_MAIL_BCC = "captivefit@realtech.one";
export const DEFAULT_SEND_LIMIT_PER_ADDRESS_PER_HOUR = 5;
export const DEFAULT_SEND_LIMIT_PER_RECIPIENT_PER_DAY = 3;
/** 40 sends are 80 emails at the mail service, which counts the copy as a second one, under its 100 a day. */
export const DEFAULT_SEND_LIMIT_TOTAL_PER_DAY = 40;
export const DEFAULT_PDF_QUEUE_MAX = 4;
export const DEFAULT_PDF_TIME_LIMIT_MS = 15_000;

/** One address: something@host.tld, with no space and none of the characters that separate or wrap addresses. */
export const ADDRESS_PATTERN = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\.]{2,}$/;

/** The address inside a sender written as `Name <address>`, or the text itself when it is only an address. */
export function addressOfSender(sender: string): string {
  const m = /^[^<>]*<([^<>]+)>$/.exec(sender.trim());
  return m ? m[1]!.trim() : sender.trim();
}

function addressFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: string, sender = false): string {
  const raw = env[name];
  const text = raw === undefined || raw.trim() === "" ? fallback : raw.trim();
  const address = sender ? addressOfSender(text) : text;
  const controls = [...text].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
  if (controls || address.length > 254 || !ADDRESS_PATTERN.test(address))
    throw new ConfigError(
      name,
      `${name} must be ${sender ? 'an email address, or "Name <address>"' : "one email address"} (got "${raw}")`,
    );
  return text;
}

/** Reads an integer variable: absent or empty gives the default; anything else must be an integer ≥ min. */
export function intFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max?: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const text = raw.trim();
  const n = /^[0-9]+$/.test(text) ? Number(text) : NaN;
  const bound = max === undefined ? `≥ ${min}` : `from ${min} to ${max}`;
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max))
    throw new ConfigError(name, `${name} must be an integer ${bound} (got "${raw}")`);
  return n;
}

function onOff(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "on") return true;
  if (v === "off") return false;
  throw new ConfigError(name, `${name} must be "on" or "off" (got "${raw}")`);
}

export function readServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const environment = environmentOf(env);
  const local = isLocalEnvironment(environment);
  const host = env.HOST?.trim() || (local ? "127.0.0.1" : "0.0.0.0");
  const pdfProof = onOff(env, "PDF_PROOF", false);
  if (pdfProof && environment !== "staging")
    throw new ConfigError(
      "PDF_PROOF",
      `PDF_PROOF must be "off" outside staging: the proof runs on staging only, never in production and not in a local environment (got "${env.PDF_PROOF}" in ${environment})`,
    );
  const send: SendConfig = {
    enabled: onOff(env, "SEND_PDF", false),
    from: addressFromEnv(env, "MAIL_FROM", DEFAULT_MAIL_FROM, true),
    replyTo: addressFromEnv(env, "MAIL_REPLY_TO", DEFAULT_MAIL_REPLY_TO),
    bcc: addressFromEnv(env, "MAIL_BCC", DEFAULT_MAIL_BCC),
    limits: {
      perAddressPerHour: intFromEnv(
        env,
        "SEND_LIMIT_PER_ADDRESS_PER_HOUR",
        DEFAULT_SEND_LIMIT_PER_ADDRESS_PER_HOUR,
        1,
      ),
      perRecipientPerDay: intFromEnv(
        env,
        "SEND_LIMIT_PER_RECIPIENT_PER_DAY",
        DEFAULT_SEND_LIMIT_PER_RECIPIENT_PER_DAY,
        1,
      ),
      totalPerDay: intFromEnv(env, "SEND_LIMIT_TOTAL_PER_DAY", DEFAULT_SEND_LIMIT_TOTAL_PER_DAY, 1),
    },
    pdf: {
      sandbox: onOff(env, "PDF_BROWSER_SANDBOX", true),
      queueMax: intFromEnv(env, "PDF_QUEUE_MAX", DEFAULT_PDF_QUEUE_MAX, 1, 20),
      timeLimitMs: intFromEnv(env, "PDF_TIME_LIMIT_MS", DEFAULT_PDF_TIME_LIMIT_MS, 1000, 25_000),
    },
  };
  return {
    environment,
    port: intFromEnv(env, "PORT", DEFAULT_PORT, 0, 65_535),
    host,
    // Locally the page is served by this server only when the send route is on: its browser opens the page here.
    serveWeb: !local || send.enabled,
    pdfProof,
    send,
  };
}
