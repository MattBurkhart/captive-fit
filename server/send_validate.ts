// Everything that arrives at POST /send-pdf is checked here, and refused by name, never defaulted. The bounds are the
// page's own (figures in thousands of dollars). Where the page would clamp a figure that is out of range, the server
// refuses it instead. What is handed on to the page is rebuilt from the checked fields only: `id` and `savedAt` are
// checked for type and length and then used for nothing.
//
// The time zone: the body may hold a fourth field, `zone`, the name of the
// visitor's time zone as their browser gives it. It is optional. Present, it must be a name of the page's own
// shape (ZONE_PATTERN), or the request is refused by name, INVALID_ZONE. Whether any runtime knows the name is not
// asked here: a well-formed name nobody knows is not a refusal, and the PDF browser decides (server/pdf_maker.ts).
import { ADDRESS_PATTERN } from "./config.ts";
import { STATE_SET } from "./states.ts";

/** The most the request's body may be, in bytes. */
export const SEND_BODY_LIMIT_BYTES = 16 * 1024;

export type SendRefusalCode =
  | "INVALID_BODY"
  | "MISSING_FIELD"
  | "UNEXPECTED_FIELD"
  | "INVALID_ADDRESS"
  | "INVALID_SCENARIO"
  | "INVALID_CONTACT"
  | "INVALID_ZONE";

/** A request refused for what it holds: 400, with the code the page reads and the field at fault. */
export class SendRefusal extends Error {
  readonly status = 400;
  readonly code: SendRefusalCode;
  readonly field: string;
  constructor(code: SendRefusalCode, field: string, message: string) {
    super(message);
    this.name = "SendRefusal";
    this.code = code;
    this.field = field;
  }
}

/** The three fields of the body, and the ten of the scenario, exactly as the page's snapshot() sends them. */
export const BODY_FIELDS = ["to", "scenario", "contact"] as const;
/** The one field the body may hold beside those three: the name of the visitor's time zone. */
export const OPTIONAL_BODY_FIELDS = ["zone"] as const;
/**
 * A time zone's name as the page sends it: 1 to 64 characters from A-Z, a-z, 0-9, _ + / and -. This is the text of
 * the page's own pattern, character for character (tests/readiness.zone.test.ts ties the two).
 */
export const ZONE_PATTERN_SOURCE = "^[A-Za-z0-9_+\\/-]{1,64}$";
export const ZONE_PATTERN = new RegExp(ZONE_PATTERN_SOURCE);
export const SCENARIO_FIELDS = [
  "id",
  "savedAt",
  "name",
  "company",
  "home",
  "prem",
  "comfort",
  "upkeep",
  "paid",
  "seq",
] as const;
export const PAID_LINES = ["GL", "WC", "Property"] as const;
export const YEAR_KINDS: ReadonlySet<string> = new Set(["typical", "bad", "good"]);

/** The scenario as it is handed to the page: the checked fields, and fixed values where the request's are unused. */
export interface CheckedScenario {
  id: string;
  savedAt: string;
  name: string;
  company: string;
  home: string;
  prem: number;
  comfort: number | null;
  upkeep: number;
  paid: { GL: number; WC: number; Property: number };
  seq: string[];
}

export interface CheckedSend {
  to: string;
  scenario: CheckedScenario;
  contact: string;
  /**
   * The name of the visitor's time zone, when the request carried one. It configures the PDF browser and is used
   * for nothing else: it is never handed to the page, logged, stored or put in the message.
   */
  zone?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isControl = (ch: string): boolean => {
  const c = ch.charCodeAt(0);
  return c < 32 || c === 127;
};

/** Control characters become spaces and the ends are trimmed, as the page's own clean() does. */
export function stripControls(text: string): string {
  return [...text]
    .map((ch) => (isControl(ch) ? " " : ch))
    .join("")
    .trim();
}

/**
 * Exactly the named keys: the first one missing, then the first one extra, is refused by name. A key in `optional`
 * may be there or not.
 */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  where: string,
  code: SendRefusalCode | null,
  optional: readonly string[] = [],
): void {
  for (const key of expected)
    if (!Object.hasOwn(value, key))
      throw new SendRefusal(code ?? "MISSING_FIELD", `${where}${key}`, `${where}${key} is missing`);
  for (const key of Object.keys(value))
    if (!expected.includes(key) && !optional.includes(key)) {
      const shown = stripControls(key).slice(0, 40);
      throw new SendRefusal(
        code ?? "UNEXPECTED_FIELD",
        `${where}${shown}`,
        `${where}${shown} is not a field this route takes`,
      );
    }
}

function figure(value: unknown, field: string, min: number, max: number, aboveMin = false): number {
  const ok =
    typeof value === "number" &&
    Number.isFinite(value) &&
    value <= max &&
    (aboveMin ? value > min : value >= min);
  if (!ok)
    throw new SendRefusal(
      "INVALID_SCENARIO",
      field,
      `${field} must be a number ${aboveMin ? `over ${min}` : `from ${min}`} to ${max}`,
    );
  return value as number;
}

function text(value: unknown, field: string, max: number, code: SendRefusalCode): string {
  if (typeof value !== "string") throw new SendRefusal(code, field, `${field} must be text`);
  const cleaned = stripControls(value);
  if (cleaned.length > max) throw new SendRefusal(code, field, `${field} must be at most ${max} characters`);
  return cleaned;
}

function checkScenario(value: unknown): CheckedScenario {
  if (!isRecord(value)) throw new SendRefusal("INVALID_SCENARIO", "scenario", "scenario must be an object");
  exactKeys(value, SCENARIO_FIELDS, "scenario.", "INVALID_SCENARIO");
  // Checked for type and length, and used for nothing.
  text(value.id, "scenario.id", 40, "INVALID_SCENARIO");
  text(value.savedAt, "scenario.savedAt", 40, "INVALID_SCENARIO");
  const name = text(value.name, "scenario.name", 60, "INVALID_SCENARIO");
  const company = text(value.company, "scenario.company", 80, "INVALID_SCENARIO");
  if (typeof value.home !== "string" || (value.home !== "" && !STATE_SET.has(value.home)))
    throw new SendRefusal(
      "INVALID_SCENARIO",
      "scenario.home",
      "scenario.home must be one of the 51 codes, or empty",
    );
  const prem = figure(value.prem, "scenario.prem", 0, 10_000, true);
  const comfort = value.comfort === null ? null : figure(value.comfort, "scenario.comfort", 0, 10_000);
  const upkeep = figure(value.upkeep, "scenario.upkeep", 0, 500);
  if (!isRecord(value.paid))
    throw new SendRefusal("INVALID_SCENARIO", "scenario.paid", "scenario.paid must be an object");
  exactKeys(value.paid, PAID_LINES, "scenario.paid.", "INVALID_SCENARIO");
  const paid = {
    GL: figure(value.paid.GL, "scenario.paid.GL", 0, 2000),
    WC: figure(value.paid.WC, "scenario.paid.WC", 0, 2000),
    Property: figure(value.paid.Property, "scenario.paid.Property", 0, 2000),
  };
  if (!(paid.GL > 0 || paid.WC > 0 || paid.Property > 0))
    throw new SendRefusal(
      "INVALID_SCENARIO",
      "scenario.paid",
      "at least one scenario.paid line must be over 0",
    );
  const seq = value.seq;
  if (
    !Array.isArray(seq) ||
    seq.length !== 5 ||
    !seq.every((y) => typeof y === "string" && YEAR_KINDS.has(y))
  )
    throw new SendRefusal(
      "INVALID_SCENARIO",
      "scenario.seq",
      "scenario.seq must be five values from typical, bad and good",
    );
  return {
    id: "sent",
    savedAt: "",
    name,
    company,
    home: value.home,
    prem,
    comfort,
    upkeep,
    paid,
    seq: [...(seq as string[])],
  };
}

/** The parsed body of POST /send-pdf, checked. Throws SendRefusal, by name, at the first thing wrong. */
export function checkSendBody(body: unknown): CheckedSend {
  if (!isRecord(body)) throw new SendRefusal("INVALID_BODY", "body", "the body must be a JSON object");
  exactKeys(body, BODY_FIELDS, "", null, OPTIONAL_BODY_FIELDS);
  const to = body.to;
  if (
    typeof to !== "string" ||
    to.length > 254 ||
    [...to].some(isControl) ||
    to !== to.trim() ||
    !ADDRESS_PATTERN.test(to)
  )
    throw new SendRefusal("INVALID_ADDRESS", "to", "to must be one email address of at most 254 characters");
  const scenario = checkScenario(body.scenario);
  const contact = text(body.contact, "contact", 120, "INVALID_CONTACT");
  // Checked last, so every refusal that existed before the field did keeps its place in the order.
  if (!Object.hasOwn(body, "zone")) return { to, scenario, contact };
  const zone = body.zone;
  if (typeof zone !== "string" || !ZONE_PATTERN.test(zone))
    throw new SendRefusal(
      "INVALID_ZONE",
      "zone",
      "zone must be a time zone's name: 1 to 64 characters from A-Z, a-z, 0-9, _, +, / and -",
    );
  return { to, scenario, contact, zone };
}
