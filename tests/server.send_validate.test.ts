// Every refusal of what arrives at POST /send-pdf, by name (exactly the ten keys of the page's snapshot() inside
// scenario). Pure functions: no server and no browser.
import { describe, expect, it } from "vitest";
import {
  BODY_FIELDS,
  checkSendBody,
  OPTIONAL_BODY_FIELDS,
  SCENARIO_FIELDS,
  SendRefusal,
  SEND_BODY_LIMIT_BYTES,
  stripControls,
  ZONE_PATTERN,
  ZONE_PATTERN_SOURCE,
} from "../server/send_validate.ts";

/** What the page sends (an example, with a name and a company). */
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
const withScenario = (over: Record<string, unknown>): Record<string, unknown> =>
  body({ scenario: { ...scenario(), ...over } });

function refusal(value: unknown): { code: string; field: string; status: number; message: string } {
  try {
    checkSendBody(value);
  } catch (e) {
    expect(e).toBeInstanceOf(SendRefusal);
    const r = e as SendRefusal;
    return { code: r.code, field: r.field, status: r.status, message: r.message };
  }
  throw new Error("accepted, where a refusal was expected");
}

describe("what the page sends is accepted", () => {
  it("the three fields and the scenario's ten keys; id and savedAt are checked and used for nothing", () => {
    expect(BODY_FIELDS).toEqual(["to", "scenario", "contact"]);
    expect(SCENARIO_FIELDS).toEqual([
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
    ]);
    expect(SEND_BODY_LIMIT_BYTES).toBe(16_384);
    expect(checkSendBody(body())).toEqual({
      to: "owner@example.com",
      contact: "captivefit@realtech.one",
      scenario: {
        id: "sent",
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
    });
  });

  it("the edges of every bound are inside it", () => {
    const edges: Array<Record<string, unknown>> = [
      { prem: 0.5 },
      { prem: 10_000 },
      { comfort: null },
      { comfort: 0 },
      { comfort: 10_000 },
      { upkeep: 0 },
      { upkeep: 500 },
      { paid: { GL: 2000, WC: 0, Property: 0 } },
      { paid: { GL: 0, WC: 0, Property: 0.1 } },
      { home: "" },
      { home: "DC" },
      { name: "", company: "" },
      { name: "n".repeat(60), company: "c".repeat(80) },
      { id: "", savedAt: "" },
      { id: "i".repeat(40), savedAt: "s".repeat(40) },
      { seq: ["good", "good", "bad", "bad", "typical"] },
    ];
    for (const over of edges)
      expect(() => checkSendBody(withScenario(over)), JSON.stringify(over)).not.toThrow();
    expect(() => checkSendBody(body({ contact: "" }))).not.toThrow();
    expect(() => checkSendBody(body({ contact: "c".repeat(120) }))).not.toThrow();
    expect(() => checkSendBody(body({ to: `${"a".repeat(242)}@example.com` }))).not.toThrow();
  });

  it("control characters are stripped from the name, the company and the contact, as the page does", () => {
    expect(stripControls("  Lone\tStar\u0000 Fuel\n")).toBe("Lone Star  Fuel");
    const checked = checkSendBody(
      body({
        contact: "call\u0007 me\r\n",
        scenario: { ...scenario(), name: "Jordan\u0001Lee", company: "Lone\nStar" },
      }),
    );
    expect(checked.scenario.name).toBe("Jordan Lee");
    expect(checked.scenario.company).toBe("Lone Star");
    expect(checked.contact).toBe("call  me");
  });

  it("markup in a name is text, and is handed on as text: the page escapes it", () => {
    const name = '<img src=x onerror="alert(1)">';
    expect(checkSendBody(withScenario({ name })).scenario.name).toBe(name);
  });
});

describe("the body's three fields, exactly", () => {
  it("a body that is not an object is INVALID_BODY", () => {
    for (const value of [null, [], "text", 7, true])
      expect(refusal(value)).toMatchObject({ code: "INVALID_BODY", status: 400 });
  });

  it("a missing field is MISSING_FIELD, by name", () => {
    for (const field of BODY_FIELDS) {
      const b = body();
      delete b[field];
      expect(refusal(b)).toMatchObject({ code: "MISSING_FIELD", field });
    }
  });

  it("any other field is UNEXPECTED_FIELD, by name: a sender, a copy address, a subject, HTML", () => {
    for (const field of ["from", "bcc", "cc", "subject", "html", "replyTo", "attachments"])
      expect(refusal(body({ [field]: "x" }))).toMatchObject({ code: "UNEXPECTED_FIELD", field });
  });
});

describe("to: one address of at most 254 characters, or INVALID_ADDRESS", () => {
  it("refuses anything that is not exactly one address", () => {
    const bad: unknown[] = [
      "",
      "not-an-address",
      "a@b",
      "a@b.c",
      "two@example.com, three@example.com",
      "two@example.com;three@example.com",
      "Name <owner@example.com>",
      "owner@example.com ",
      " owner@example.com",
      "owner @example.com",
      "owner@example.com\nbcc: other@example.com",
      "owner@exam\u0000ple.com",
      `${"a".repeat(243)}@example.com`,
      ["owner@example.com"],
      { address: "owner@example.com" },
      7,
      null,
    ];
    for (const to of bad)
      expect(refusal(body({ to })), JSON.stringify(to)).toMatchObject({
        code: "INVALID_ADDRESS",
        field: "to",
      });
  });
});

describe("scenario: the page's own bounds, or INVALID_SCENARIO naming the field", () => {
  it("must be an object with exactly the ten keys", () => {
    for (const value of [null, [], "x", 7])
      expect(refusal(body({ scenario: value }))).toMatchObject({
        code: "INVALID_SCENARIO",
        field: "scenario",
      });
    for (const key of SCENARIO_FIELDS) {
      const s = scenario();
      delete s[key];
      expect(refusal(body({ scenario: s }))).toMatchObject({
        code: "INVALID_SCENARIO",
        field: `scenario.${key}`,
      });
    }
    for (const key of ["counsel", "to", "html", "__proto__x"])
      expect(refusal(withScenario({ [key]: 1 }))).toMatchObject({
        code: "INVALID_SCENARIO",
        field: `scenario.${key}`,
      });
  });

  it("each field out of its bound is refused, by name, never clamped", () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ["scenario.id", { id: 7 }],
      ["scenario.id", { id: "i".repeat(41) }],
      ["scenario.savedAt", { savedAt: null }],
      ["scenario.savedAt", { savedAt: "s".repeat(41) }],
      ["scenario.name", { name: 7 }],
      ["scenario.name", { name: "n".repeat(61) }],
      ["scenario.company", { company: ["x"] }],
      ["scenario.company", { company: "c".repeat(81) }],
      ["scenario.home", { home: "ZZ" }],
      ["scenario.home", { home: "tx" }],
      ["scenario.home", { home: null }],
      ["scenario.prem", { prem: 0 }],
      ["scenario.prem", { prem: -1 }],
      ["scenario.prem", { prem: 10_000.5 }],
      ["scenario.prem", { prem: "1000" }],
      ["scenario.prem", { prem: null }],
      ["scenario.comfort", { comfort: -1 }],
      ["scenario.comfort", { comfort: 10_001 }],
      ["scenario.comfort", { comfort: "2500" }],
      ["scenario.upkeep", { upkeep: -0.1 }],
      ["scenario.upkeep", { upkeep: 501 }],
      ["scenario.upkeep", { upkeep: null }],
      ["scenario.paid", { paid: null }],
      ["scenario.paid", { paid: [60, 50, 75] }],
      ["scenario.paid.Property", { paid: { GL: 60, WC: 50 } }],
      ["scenario.paid.Auto", { paid: { GL: 60, WC: 50, Property: 75, Auto: 1 } }],
      ["scenario.paid.GL", { paid: { GL: 2001, WC: 50, Property: 75 } }],
      ["scenario.paid.WC", { paid: { GL: 60, WC: -1, Property: 75 } }],
      ["scenario.paid.Property", { paid: { GL: 60, WC: 50, Property: "75" } }],
      ["scenario.paid", { paid: { GL: 0, WC: 0, Property: 0 } }],
      ["scenario.seq", { seq: ["typical", "typical", "bad", "typical"] }],
      ["scenario.seq", { seq: ["typical", "typical", "bad", "typical", "typical", "typical"] }],
      ["scenario.seq", { seq: ["typical", "typical", "worse", "typical", "typical"] }],
      ["scenario.seq", { seq: "typical" }],
    ];
    for (const [field, over] of bad)
      expect(refusal(withScenario(over)), JSON.stringify(over)).toMatchObject({
        code: "INVALID_SCENARIO",
        field,
        status: 400,
      });
  });

  it("a figure that is not a finite number is refused", () => {
    // What JSON cannot carry cannot arrive, but the check does not lean on that.
    for (const prem of [Number.NaN, Number.POSITIVE_INFINITY])
      expect(refusal(withScenario({ prem }))).toMatchObject({
        code: "INVALID_SCENARIO",
        field: "scenario.prem",
      });
  });
});

describe("contact: plain text of at most 120 characters, or INVALID_CONTACT", () => {
  it("refuses what is not text, and text that is too long", () => {
    for (const contact of [null, 7, ["x"], { a: 1 }, "c".repeat(121)])
      expect(refusal(body({ contact }))).toMatchObject({ code: "INVALID_CONTACT", field: "contact" });
  });
});

describe("a refusal never repeats the visitor's own values", () => {
  it("its message names the field and the rule, and holds no address, name or figure from the request", () => {
    const r = refusal(
      body({ to: "owner@example.com", scenario: { ...scenario(), name: "Jordan Lee", prem: 123456 } }),
    );
    expect(r.message).toBe("scenario.prem must be a number over 0 to 10000");
    for (const leaked of ["owner@example.com", "Jordan", "123456"]) expect(r.message).not.toContain(leaked);
  });
});

// The body may hold a fourth field, the name of
// the visitor's time zone. Whether a runtime knows a well-formed name is not asked here: the PDF browser decides
// (tests-site/send_pdf.site.test.ts).
describe("zone: optional; a time zone's name of the page's own shape, or INVALID_ZONE", () => {
  it("the one optional field is zone, and its pattern is 1 to 64 characters from A-Z a-z 0-9 _ + / -", () => {
    expect(OPTIONAL_BODY_FIELDS).toEqual(["zone"]);
    expect(ZONE_PATTERN_SOURCE).toBe("^[A-Za-z0-9_+\\/-]{1,64}$");
    expect(ZONE_PATTERN.flags).toBe("");
  });

  it("with no zone the result is what it was: the three fields and no zone at all", () => {
    expect(Object.keys(checkSendBody(body())).sort()).toEqual(["contact", "scenario", "to"]);
  });

  it("a well-formed name is accepted and handed on exactly as it came, whether or not any runtime knows it", () => {
    const names = [
      "America/Chicago",
      "Asia/Calcutta",
      "Asia/Kolkata",
      "Pacific/Kiritimati",
      "Pacific/Pago_Pago",
      "America/Argentina/Buenos_Aires",
      "America/Port-au-Prince",
      "Etc/GMT+5",
      "Etc/GMT-14",
      "UTC",
      // Well-formed, and no zone anywhere: not a refusal.
      "Mars/Olympus",
      "Not_A_Zone",
      "x",
      "z".repeat(64),
    ];
    for (const zone of names)
      expect(checkSendBody(body({ zone })), zone).toEqual({ ...checkSendBody(body()), zone });
  });

  it("a malformed zone is refused by name: not text, empty, over 64 characters, or a character outside the set", () => {
    const bad: unknown[] = [
      7,
      null,
      true,
      ["America/Chicago"],
      { name: "America/Chicago" },
      "",
      "z".repeat(65),
      "America/Chicago ",
      " America/Chicago",
      "America Chicago",
      "America/Chicago\n",
      "America/Chicago\u0000",
      "Europe/Zürich",
      "America/Chicago;",
      "America/Chicago,UTC",
      "America.Chicago",
      "America:Chicago",
      "America\\Chicago",
      "UTC+05:30",
      "(UTC)",
      "<script>",
    ];
    for (const zone of bad)
      expect(refusal(body({ zone })), JSON.stringify(zone)).toMatchObject({
        code: "INVALID_ZONE",
        field: "zone",
        status: 400,
      });
  });

  it("the refusal states the rule and never repeats the value", () => {
    const r = refusal(body({ zone: "Somewhere Secret!" }));
    expect(r.message).toBe(
      "zone must be a time zone's name: 1 to 64 characters from A-Z, a-z, 0-9, _, +, / and -",
    );
    for (const leaked of ["Somewhere", "Secret"]) expect(r.message).not.toContain(leaked);
  });

  it("zone is checked last: every refusal that existed before it keeps its place", () => {
    expect(refusal(body({ zone: "", to: "not-an-address" }))).toMatchObject({ code: "INVALID_ADDRESS" });
    expect(refusal({ ...withScenario({ prem: 0 }), zone: "" })).toMatchObject({
      code: "INVALID_SCENARIO",
      field: "scenario.prem",
    });
    expect(refusal(body({ zone: "", contact: 7 }))).toMatchObject({ code: "INVALID_CONTACT" });
    const missing = body({ zone: "" });
    delete missing.contact;
    expect(refusal(missing)).toMatchObject({ code: "MISSING_FIELD", field: "contact" });
  });

  it("any other fifth field is still UNEXPECTED_FIELD, by name, with a zone beside it or without", () => {
    for (const field of ["subject", "html", "timezone", "Zone", "zones", "tz", "from"]) {
      expect(refusal(body({ zone: "America/Chicago", [field]: "x" }))).toMatchObject({
        code: "UNEXPECTED_FIELD",
        field,
      });
      expect(refusal(body({ [field]: "x" }))).toMatchObject({ code: "UNEXPECTED_FIELD", field });
    }
  });

  it("the scenario takes no zone: inside it the key is refused like any other", () => {
    expect(refusal(withScenario({ zone: "America/Chicago" }))).toMatchObject({
      code: "INVALID_SCENARIO",
      field: "scenario.zone",
    });
  });
});
