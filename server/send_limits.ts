// The three limits on POST /send-pdf. Held in memory only, so a restart begins the counts again; the mail service's
// own quota stands behind them.
//   - per network address: `perAddressPerHour` sends in any hour. The only limit the page is told to wait out
//     (429 RATE_LIMITED, "try again in a few minutes"). Taken when a request has passed every check, and kept
//     whatever happens next: it is what protects the browser. The one exception: a send refused because the server
//     is stopping (SERVER_STOPPING) gets all three of its counts back.
//   - per recipient: `perRecipientPerDay` sends in any 24 hours;
//   - in all: `totalPerDay` sends in a UTC day, the day the mail service counts by.
//     The two daily limits are reserved together before the PDF is made, and given back if no message was handed to
//     the mail service (the PDF could not be made), so a failure of ours never uses up a visitor's day.
// Nothing here keeps an address: a network address and a recipient are held only as a hash salted afresh in each
// process. A recipient is trimmed and lower-cased before it is hashed. Erasable TypeScript only.
import { createHash, randomBytes } from "node:crypto";

export interface SendLimitsOptions {
  perAddressPerHour: number;
  perRecipientPerDay: number;
  totalPerDay: number;
  /** Milliseconds since 1970; tests pass a clock. */
  now?: () => number;
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** Above this many keys, a take first drops the keys whose times have all passed. */
const SWEEP_ABOVE = 10_000;

export type AddressAdmission = { ok: true } | { ok: false; retryAfterSeconds: number };
export type SendReservation = { ok: true; release(): void } | { ok: false; limit: "recipient" | "total" };

export class SendLimits {
  private readonly salt = randomBytes(16);
  private readonly byAddress = new Map<string, number[]>();
  private readonly byRecipient = new Map<string, number[]>();
  private day = -1;
  private sentToday = 0;
  private readonly perAddressPerHour: number;
  private readonly perRecipientPerDay: number;
  private readonly totalPerDay: number;
  private readonly now: () => number;

  constructor(opts: SendLimitsOptions) {
    this.perAddressPerHour = opts.perAddressPerHour;
    this.perRecipientPerDay = opts.perRecipientPerDay;
    this.totalPerDay = opts.totalPerDay;
    this.now = opts.now ?? (() => Date.now());
  }

  private key(kind: string, value: string): string {
    return createHash("sha256").update(this.salt).update(kind).update("\n").update(value).digest("hex");
  }

  /** The times still inside the window, for one key; other keys are swept when the map has grown large. */
  private recent(map: Map<string, number[]>, key: string, windowMs: number, t: number): number[] {
    if (map.size > SWEEP_ABOVE)
      for (const [k, times] of map) if (times.every((x) => t - x >= windowMs)) map.delete(k);
    const kept = (map.get(key) ?? []).filter((x) => t - x < windowMs);
    if (kept.length) map.set(key, kept);
    else map.delete(key);
    return kept;
  }

  /** One send for this network address, or how long until its oldest send in the hour has passed. */
  takeAddress(address: string): AddressAdmission {
    const t = this.now();
    const key = this.key("address", address);
    const times = this.recent(this.byAddress, key, HOUR_MS, t);
    if (times.length >= this.perAddressPerHour)
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil((times[0]! + HOUR_MS - t) / 1000)),
      };
    this.byAddress.set(key, [...times, t]);
    return { ok: true };
  }

  /**
   * Gives back the most recent send counted for this network address. Used only when that send is then refused
   * because the server is stopping (SERVER_STOPPING): a visitor's hour is not used up by the server's own leaving.
   */
  giveBackAddress(address: string): void {
    const key = this.key("address", address);
    const times = this.byAddress.get(key);
    if (!times?.length) return;
    if (times.length === 1) this.byAddress.delete(key);
    else this.byAddress.set(key, times.slice(0, -1));
  }

  /** Reserves one send to this recipient against both daily limits, or says which limit is reached. */
  reserveSend(recipient: string): SendReservation {
    const t = this.now();
    const today = Math.floor(t / DAY_MS);
    if (today !== this.day) {
      this.day = today;
      this.sentToday = 0;
    }
    const key = this.key("recipient", recipient.trim().toLowerCase());
    const times = this.recent(this.byRecipient, key, DAY_MS, t);
    if (times.length >= this.perRecipientPerDay) return { ok: false, limit: "recipient" };
    if (this.sentToday >= this.totalPerDay) return { ok: false, limit: "total" };
    this.byRecipient.set(key, [...times, t]);
    this.sentToday++;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const now = (this.byRecipient.get(key) ?? []).slice();
        const at = now.indexOf(t);
        if (at !== -1) now.splice(at, 1);
        if (now.length) this.byRecipient.set(key, now);
        else this.byRecipient.delete(key);
        if (this.day === today && this.sentToday > 0) this.sentToday--;
      },
    };
  }

  /** The keys remembered (tests). */
  size(): { addresses: number; recipients: number; sentToday: number } {
    return { addresses: this.byAddress.size, recipients: this.byRecipient.size, sentToday: this.sentToday };
  }
}
