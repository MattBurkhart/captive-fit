// The server owns its shutdown.
//
// Why. The library that starts the PDF browser used to take over the stop signals for as long as a browser was
// alive: on SIGTERM it closed the browser and the server carried on; on SIGINT it exited at once, cutting off
// whatever was in flight. With no browser alive Node's own default applied, which also cuts everything off. The
// browser is now launched with the library's signal handlers off (server/pdf_maker.ts), and this file decides.
//
// On the first SIGTERM, SIGINT or SIGHUP:
//   1. the server stops accepting connections;
//   2. a send that arrives is refused, 503 SERVER_STOPPING, and so at once is a send still waiting for the browser
//      (every count taken for it is given back);
//   3. the one PDF being made may finish, and its message may be handed to the mail service, for up to
//      SHUTDOWN_NO_NEW_MAIL_AFTER_MS; then the browser is closed under it and it is refused by the same name.
//      A limit that follows from step 1: the browser loads the page from this server over a new connection, so
//      a PDF that had not yet loaded the page when the signal came cannot load it any more. It fails, and its
//      send is refused by the same name with its counts given back. Only a PDF already past that point finishes;
//   4. a message already handed to the mail service is awaited (that call has its own limit of 10 s): a send is
//      never half-sent, and never sent twice;
//   5. the browser is closed and the process exits 0.
// SHUTDOWN_BOUND_MS after the signal the process exits 1 whatever is still in flight. A second signal exits at once
// with 128 plus the signal's number (143 for SIGTERM, 130 for SIGINT, 129 for SIGHUP). Whenever the process exits,
// the library's own exit handler kills any browser it started, so none is left behind.
//
// The host. Railway sends SIGTERM to the old deployment and then SIGKILL after RAILWAY_DEPLOYMENT_DRAINING_SECONDS,
// whose default is 0. The bound here fits a value of 25, set on the deployment. With the default, the
// process is killed at once and none of this has time to happen.
//
// Installed only by the real start command (server/index.ts), never by a server a test starts in-process.
// Erasable TypeScript only.
import type http from "node:http";
import type { PdfService } from "./pdf_maker.ts";
import type { SendStopping } from "./send_pdf.ts";

/** From the signal: the process has exited by now, whatever is in flight. */
export const SHUTDOWN_BOUND_MS = 20_000;
/** From the signal: no message is handed to the mail service after this, and the browser is closed. */
export const SHUTDOWN_NO_NEW_MAIL_AFTER_MS = 10_000;

export type StopSignal = "SIGTERM" | "SIGINT" | "SIGHUP";
export const STOP_SIGNALS: readonly StopSignal[] = ["SIGTERM", "SIGINT", "SIGHUP"];
const SIGNAL_NUMBER: Record<StopSignal, number> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

/** The exit code of a second signal: 128 plus the signal's number, as a shell reports a process a signal killed. */
export const exitCodeOfSignal = (signal: StopSignal): number => 128 + SIGNAL_NUMBER[signal];

export interface ShutdownDeps {
  server: http.Server;
  sending: SendStopping;
  pdf: PdfService;
  /** Ends the process (tests record the code instead). */
  exit: (code: number) => void;
  log?: (line: string) => void;
  boundMs?: number;
  noNewMailAfterMs?: number;
}

export interface Shutdown {
  /** True from the first signal on. */
  readonly begun: boolean;
  /** One stop signal has arrived. */
  begin(signal: StopSignal): void;
}

export function createShutdown(deps: ShutdownDeps): Shutdown {
  const log = deps.log ?? ((line: string) => console.log(line));
  const boundMs = deps.boundMs ?? SHUTDOWN_BOUND_MS;
  const noNewMailAfterMs = deps.noNewMailAfterMs ?? SHUTDOWN_NO_NEW_MAIL_AFTER_MS;
  let begun = false;
  let exited = false;
  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    deps.exit(code);
  };

  return {
    get begun() {
      return begun;
    },
    begin(signal) {
      if (begun) {
        log(`stopping: a second signal (${signal}); exiting at once`);
        return exit(exitCodeOfSignal(signal));
      }
      begun = true;
      log(
        `stopping on ${signal}: no new connections or sends; ${deps.sending.inFlight()} send(s) in flight; ` +
          `exits within ${Math.round(boundMs / 1000)} s`,
      );
      deps.sending.begin(noNewMailAfterMs);
      deps.pdf.stop();
      deps.server.close();
      deps.server.closeIdleConnections();

      const forced = setTimeout(() => {
        log("stopping: the bound has passed with work still in flight; exiting");
        exit(1);
      }, boundMs);
      // At the cut-off the browser is closed under a PDF still being made; the send it belonged to is refused.
      const cutOff = setTimeout(() => void deps.pdf.halt().catch(() => undefined), noNewMailAfterMs);

      void deps.sending
        .idle()
        .then(() => {
          clearTimeout(cutOff);
          return deps.pdf.close().catch(() => undefined);
        })
        .then(() => {
          clearTimeout(forced);
          log("stopped: nothing left in flight");
          exit(0);
        });
    },
  };
}
