// Selects the mail adapter from the environment and refuses a stand-in outside a local environment: the server does
// not start with one there, and CI asserts it (scripts/guard_check.ts).
import path from "node:path";
import { REPO_ROOT } from "../repo_root.ts";
import { createLocalMail } from "./mail.local.ts";
import { createResendMail } from "./mail.resend.ts";
import { createNoAdapters } from "./none.ts";
import type { Adapters, AdapterInfo } from "./types.ts";

export type Environment = "local" | "test" | "staging" | "production";

export class StandInRefusedError extends Error {
  readonly code = "STAND_IN_REFUSED";
  readonly environment: Environment;
  readonly standIns: AdapterInfo[];
  constructor(environment: Environment, standIns: AdapterInfo[]) {
    super(
      `refusing to start in ${environment} with stand-in adapter(s): ${standIns.map((a) => `${a.seam} (${a.name})`).join(", ")}`,
    );
    this.name = "StandInRefusedError";
    this.environment = environment;
    this.standIns = standIns;
  }
}

/** Reads the environment name. NODE_ENV=production or staging is "not local"; anything else is local or test. */
export function environmentOf(env: NodeJS.ProcessEnv): Environment {
  const e = (env.NODE_ENV ?? "").toLowerCase();
  if (e === "production") return "production";
  if (e === "staging") return "staging";
  if (e === "test") return "test";
  return "local";
}

export function isLocalEnvironment(environment: Environment): boolean {
  return environment === "local" || environment === "test";
}

/** Throws when any adapter is a stand-in and the environment is not local. */
export function assertNoStandInOutsideLocal(adapters: Adapters, environment: Environment): void {
  if (isLocalEnvironment(environment)) return;
  const standIns = Object.values(adapters).filter((a) => a.kind === "stand-in");
  if (standIns.length) throw new StandInRefusedError(environment, standIns);
}

export interface SelectOptions {
  dataDir?: string;
}

/**
 * ADAPTERS=local (the default) selects the stand-in, which writes each message to a mailbox file; ADAPTERS=none
 * selects no mail adapter (a call to it throws AdapterNotConfiguredError). MAIL_ADAPTER=resend puts the mail
 * service's adapter (server/adapters/mail.resend.ts) in the seam whatever ADAPTERS says. The guard runs on every
 * selection.
 */
export function selectAdapters(env: NodeJS.ProcessEnv = process.env, opts: SelectOptions = {}): Adapters {
  const environment = environmentOf(env);
  const which = (env.ADAPTERS ?? "local").toLowerCase();
  const dataDir = opts.dataDir ?? env.DATA_DIR ?? path.join(REPO_ROOT, ".local");
  let adapters: Adapters;
  if (which === "local") {
    adapters = { mail: createLocalMail(path.join(dataDir, "mailbox.jsonl")) };
  } else if (which === "none") {
    adapters = createNoAdapters();
  } else {
    throw new Error(`ADAPTERS must be "local" or "none" (got "${which}")`);
  }
  // The mail service's adapter has its own variable: a deployment keeps ADAPTERS=none and sets MAIL_ADAPTER=resend.
  // Unset or empty: mail follows ADAPTERS.
  const mail = (env.MAIL_ADAPTER ?? "").trim().toLowerCase();
  if (mail === "resend") adapters = { ...adapters, mail: createResendMail(env) };
  else if (mail !== "") throw new Error(`MAIL_ADAPTER must be "resend" or unset (got "${env.MAIL_ADAPTER}")`);
  assertNoStandInOutsideLocal(adapters, environment);
  return adapters;
}
