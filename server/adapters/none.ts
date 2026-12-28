// ADAPTERS=none: no mail adapter. It reports "not configured", so the send route answers 503 without calling it; a
// call throws AdapterNotConfiguredError, by name. Nothing is quietly defaulted.
import type { Adapters, MailAdapter } from "./types.ts";

export class AdapterNotConfiguredError extends Error {
  readonly code = "ADAPTER_NOT_CONFIGURED";
  readonly seam: MailAdapter["seam"];
  constructor(seam: MailAdapter["seam"], method: string) {
    super(`no ${seam} adapter is configured (ADAPTERS=none): ${seam}.${method} cannot run`);
    this.name = "AdapterNotConfiguredError";
    this.seam = seam;
  }
}

export function createNoAdapters(): Adapters {
  const mail: MailAdapter = {
    seam: "mail",
    name: "none",
    kind: "none",
    reports: "not configured",
    sendReport() {
      throw new AdapterNotConfiguredError("mail", "sendReport");
    },
  };
  return { mail: Object.freeze(mail) };
}
