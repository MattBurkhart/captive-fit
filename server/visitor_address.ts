// The visitor's network address behind Railway's edge, for the send route's limits.
//
// What Railway says. Its documentation ("Public Networking", specs and limits) lists the headers its edge sets on a
// request, and names one for this: X-Real-IP, "for identifying client's remote IP". It does not document
// X-Forwarded-For. Railway's staff, in its help forum on 2026-10-05, add: the edge overwrites a caller's own
// X-Real-IP and X-Forwarded-For on every public request; use X-Real-IP for rate limiting; the number of proxy hops
// is not fixed; and this is current behaviour, not a guarantee.
//
// So, outside a local environment, the visitor's address is the X-Real-IP header when it holds exactly one valid
// address, and the socket's own address otherwise (every such request then shares one count, which limits more, not
// less). X-Forwarded-For is never read here: nothing a visitor writes in it can choose their address. Locally there
// is no edge, a visitor could write X-Real-IP themselves, and the socket's address is used.
//
// Whether the edge really overwrites a caller's X-Real-IP can only be seen on the host. addressCheck answers that
// without showing or logging any address: it says only whether headers are present, whether they are public
// addresses, and whether they equal a made-up value the caller sent along as `probe`.
import type { IncomingMessage } from "node:http";
import net from "node:net";

export interface VisitorAddress {
  address: string;
  from: "x-real-ip" | "socket";
}

const headerText = (req: IncomingMessage, name: string): string => {
  const raw = req.headers[name];
  return (Array.isArray(raw) ? raw.join(",") : (raw ?? "")).trim();
};

export function visitorAddress(req: IncomingMessage, behindEdge: boolean): VisitorAddress {
  const socket = req.socket.remoteAddress ?? "unknown";
  if (!behindEdge) return { address: socket, from: "socket" };
  const real = headerText(req, "x-real-ip");
  // Two X-Real-IP lines arrive joined by a comma, which is not an address: the socket's is used.
  return net.isIP(real)
    ? { address: real.toLowerCase(), from: "x-real-ip" }
    : { address: socket, from: "socket" };
}

/** Whether an address is one of the public internet's: not private, loopback, link-local or carrier-shared. */
export function isPublicAddress(ip: string): boolean | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const text = mapped ? mapped[1]! : ip;
  if (net.isIPv4(text)) {
    const [a, b] = text.split(".").map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    return true;
  }
  if (net.isIPv6(text)) {
    const lower = text.toLowerCase();
    if (lower === "::1" || lower === "::") return false;
    if (/^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)) return false;
    return true;
  }
  return null;
}

/** What addressCheck reports: yes-or-no answers only, never an address. */
export interface AddressCheck {
  /** Where the send route would take this request's address from. */
  chosen: "x-real-ip" | "socket";
  xRealIp: {
    present: boolean;
    /** Exactly one valid address. */
    valid: boolean;
    public: boolean | null;
    /** Whether it equals the made-up value the caller sent as `probe`: true means a visitor can choose it. */
    equalsProbe: boolean | null;
  };
  xForwardedFor: {
    entries: number;
    firstEqualsXRealIp: boolean | null;
    lastEqualsXRealIp: boolean | null;
    anyEqualsProbe: boolean | null;
  };
  socket: { public: boolean | null };
}

export function addressCheck(req: IncomingMessage, behindEdge: boolean, probe: string | null): AddressCheck {
  const real = headerText(req, "x-real-ip");
  const valid = net.isIP(real) !== 0;
  const forwarded = headerText(req, "x-forwarded-for")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const wanted = probe ? probe.trim().toLowerCase() : null;
  const same = (a: string | undefined): boolean | null =>
    valid && a !== undefined ? a === real.toLowerCase() : null;
  return {
    chosen: visitorAddress(req, behindEdge).from,
    xRealIp: {
      present: real !== "",
      valid,
      public: valid ? isPublicAddress(real) : null,
      equalsProbe: wanted === null ? null : real.toLowerCase() === wanted,
    },
    xForwardedFor: {
      entries: forwarded.length,
      firstEqualsXRealIp: same(forwarded[0]),
      lastEqualsXRealIp: same(forwarded[forwarded.length - 1]),
      anyEqualsProbe: wanted === null ? null : forwarded.includes(wanted),
    },
    socket: { public: isPublicAddress(req.socket.remoteAddress ?? "") },
  };
}
