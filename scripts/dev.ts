// `npm run dev`: the page and its send route on this machine. The
// page is copied into dist/web (scripts/build_web.ts), then the server starts with SEND_PDF=on, so it serves the page
// at http://127.0.0.1:8787 and its send route makes the PDF there; with the local stand-in (ADAPTERS=local, the
// default) each emailed PDF is written to the mailbox file under .local/, and nothing is sent. Any variable set in
// the shell wins over SEND_PDF=on.
import { spawn } from "node:child_process";
import { buildWeb } from "./build_web.ts";

buildWeb();
const server = spawn(process.execPath, ["server/index.ts"], {
  stdio: "inherit",
  env: { SEND_PDF: "on", ...process.env },
});
const stop = () => server.kill("SIGTERM");
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.on("exit", (code) => process.exit(code ?? 0));
