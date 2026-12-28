// Each of the three limits on POST /send-pdf, with a clock the test moves. No server and no browser.
import { describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS, SendLimits } from "../server/send_limits.ts";
import {
  DEFAULT_SEND_LIMIT_PER_ADDRESS_PER_HOUR,
  DEFAULT_SEND_LIMIT_PER_RECIPIENT_PER_DAY,
  DEFAULT_SEND_LIMIT_TOTAL_PER_DAY,
  readServerConfig,
} from "../server/config.ts";

/** Noon UTC on 16 November 2026, so a test can cross midnight on purpose. */
const NOON = Date.UTC(2026, 10, 16, 12, 0, 0);

function limits(
  over: Partial<{ perAddressPerHour: number; perRecipientPerDay: number; totalPerDay: number }> = {},
) {
  const clock = { t: NOON };
  const l = new SendLimits({
    perAddressPerHour: 5,
    perRecipientPerDay: 3,
    totalPerDay: 40,
    ...over,
    now: () => clock.t,
  });
  return { l, clock };
}

describe("the defaults", () => {
  it("are 5 an hour per address, 3 a day per recipient, and 40 a day in all", () => {
    expect(DEFAULT_SEND_LIMIT_PER_ADDRESS_PER_HOUR).toBe(5);
    expect(DEFAULT_SEND_LIMIT_PER_RECIPIENT_PER_DAY).toBe(3);
    // The mail service counts the copy as a second email: 40 sends are 80 of its 100 a day.
    expect(DEFAULT_SEND_LIMIT_TOTAL_PER_DAY).toBe(40);
    expect(readServerConfig({}).send.limits).toEqual({
      perAddressPerHour: 5,
      perRecipientPerDay: 3,
      totalPerDay: 40,
    });
  });
});

describe("per network address: so many in any hour", () => {
  it("admits five, refuses the sixth with the time to wait, and admits again as the hour moves on", () => {
    const { l, clock } = limits();
    for (let i = 0; i < 5; i++) {
      expect(l.takeAddress("203.0.113.7"), `send ${i + 1}`).toEqual({ ok: true });
      clock.t += 60_000;
    }
    // Five minutes after the first; the first leaves the hour in 55 minutes.
    expect(l.takeAddress("203.0.113.7")).toEqual({ ok: false, retryAfterSeconds: 55 * 60 });
    // A refused request is not counted: the wait does not grow.
    expect(l.takeAddress("203.0.113.7")).toEqual({ ok: false, retryAfterSeconds: 55 * 60 });
    clock.t = NOON + HOUR_MS;
    expect(l.takeAddress("203.0.113.7")).toEqual({ ok: true });
    expect(l.takeAddress("203.0.113.7").ok).toBe(false);
  });

  it("counts each address by itself", () => {
    const { l } = limits();
    for (let i = 0; i < 5; i++) expect(l.takeAddress("203.0.113.7").ok).toBe(true);
    expect(l.takeAddress("203.0.113.7").ok).toBe(false);
    expect(l.takeAddress("203.0.113.8").ok).toBe(true);
    expect(l.takeAddress("2001:db8::1").ok).toBe(true);
  });
});

describe("per recipient: so many in any 24 hours", () => {
  it("reserves three, refuses the fourth by name, and reserves again a day after the first", () => {
    const { l, clock } = limits();
    for (let i = 0; i < 3; i++) {
      expect(l.reserveSend("owner@example.com").ok, `send ${i + 1}`).toBe(true);
      clock.t += HOUR_MS;
    }
    expect(l.reserveSend("owner@example.com")).toEqual({ ok: false, limit: "recipient" });
    expect(l.reserveSend("other@example.com").ok).toBe(true);
    clock.t = NOON + DAY_MS;
    expect(l.reserveSend("owner@example.com").ok).toBe(true);
    expect(l.reserveSend("owner@example.com")).toEqual({ ok: false, limit: "recipient" });
  });

  it("an address is trimmed and lower-cased before it is counted", () => {
    const { l } = limits();
    expect(l.reserveSend("Owner@Example.com").ok).toBe(true);
    expect(l.reserveSend("  owner@example.COM ").ok).toBe(true);
    expect(l.reserveSend("OWNER@EXAMPLE.COM").ok).toBe(true);
    expect(l.reserveSend("owner@example.com")).toEqual({ ok: false, limit: "recipient" });
  });
});

describe("in all: so many in a UTC day", () => {
  it("reserves forty, refuses the forty-first by name, and begins again at midnight UTC", () => {
    const { l, clock } = limits();
    for (let i = 0; i < 40; i++) expect(l.reserveSend(`r${i}@example.com`).ok, `send ${i + 1}`).toBe(true);
    expect(l.reserveSend("one-more@example.com")).toEqual({ ok: false, limit: "total" });
    clock.t = Date.UTC(2026, 10, 16, 23, 59, 59);
    expect(l.reserveSend("one-more@example.com")).toEqual({ ok: false, limit: "total" });
    clock.t = Date.UTC(2026, 10, 17, 0, 0, 0);
    expect(l.reserveSend("one-more@example.com").ok).toBe(true);
    expect(l.size().sentToday).toBe(1);
  });

  it("when both daily limits are reached, the recipient's is the one named", () => {
    const { l } = limits({ totalPerDay: 3 });
    for (let i = 0; i < 3; i++) expect(l.reserveSend("owner@example.com").ok).toBe(true);
    expect(l.reserveSend("owner@example.com")).toEqual({ ok: false, limit: "recipient" });
    expect(l.reserveSend("other@example.com")).toEqual({ ok: false, limit: "total" });
  });
});

describe("a reservation is given back when no message was handed to the mail service", () => {
  it("release returns both counts, once", () => {
    const { l } = limits({ perRecipientPerDay: 1, totalPerDay: 1 });
    const first = l.reserveSend("owner@example.com");
    expect(first.ok).toBe(true);
    expect(l.reserveSend("owner@example.com")).toEqual({ ok: false, limit: "recipient" });
    expect(l.reserveSend("other@example.com")).toEqual({ ok: false, limit: "total" });
    if (first.ok) {
      first.release();
      first.release();
    }
    expect(l.size()).toMatchObject({ recipients: 0, sentToday: 0 });
    expect(l.reserveSend("owner@example.com").ok).toBe(true);
    expect(l.reserveSend("other@example.com")).toEqual({ ok: false, limit: "total" });
  });

  it("a refused reservation uses up nothing", () => {
    const { l } = limits({ totalPerDay: 1 });
    expect(l.reserveSend("a@example.com").ok).toBe(true);
    for (let i = 0; i < 5; i++) expect(l.reserveSend("b@example.com")).toEqual({ ok: false, limit: "total" });
    expect(l.size()).toMatchObject({ recipients: 1, sentToday: 1 });
  });
});

describe("nothing is kept that could be read back", () => {
  it("an address and a recipient are held only as salted hashes, different in each process", () => {
    const a = new SendLimits({ perAddressPerHour: 5, perRecipientPerDay: 3, totalPerDay: 40 });
    const b = new SendLimits({ perAddressPerHour: 5, perRecipientPerDay: 3, totalPerDay: 40 });
    a.takeAddress("203.0.113.7");
    a.reserveSend("owner@example.com");
    b.takeAddress("203.0.113.7");
    b.reserveSend("owner@example.com");
    const held = (l: SendLimits): string =>
      JSON.stringify(
        [...(l as unknown as { byAddress: Map<string, number[]> }).byAddress.keys()].concat([
          ...(l as unknown as { byRecipient: Map<string, number[]> }).byRecipient.keys(),
        ]),
      );
    for (const text of [held(a), held(b)]) {
      expect(text).not.toContain("203.0.113.7");
      expect(text).not.toContain("owner");
      expect(text).toMatch(/^\["[0-9a-f]{64}","[0-9a-f]{64}"\]$/);
    }
    expect(held(a)).not.toBe(held(b));
  });
});
