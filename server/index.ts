// The Node 22 HTTP server: the readiness page and its send route. GET /health is the host's health check (a fast 200).
// The mail adapter is selected at start (server/adapters/index.ts) and the server refuses to start with a
// stand-in outside a local environment. Settings come from the environment (server/config.ts, .env.example); outside
// a local environment the site (dist/web) is served from this same origin: the readiness page at / and at every path
// that is not a file or an API route (server/static.ts). The server never logs a request body or a visitor's
// figures, and no handler's exception escapes the listener.
// The PDF proof: with PDF_PROOF=on, GET /pdf-proof.pdf runs the headless-browser proof when it is asked for and
// GET /health then shows its result (server/pdf_proof.ts). Nothing of it runs at start-up.
// The send route: POST /send-pdf emails the PDF the page makes (server/send_pdf.ts), behind the SEND_PDF switch and its
// three limits; with the switch off, or no mail adapter that can deliver, it answers 503. With PDF_PROOF=on (staging
// only) GET /address-check answers, in yes-or-no terms and with no address, how the visitor's address is found.
// Shutdown: started by the real start command, the server stops on SIGTERM, SIGINT or SIGHUP by its own rules
// (server/shutdown.ts): sends in flight finish or are refused by name, the browser is closed, and it exits.
// Response headers: the request listener sets Referrer-Policy,
// X-Content-Type-Options and a Content-Security-Policy on every response before any route runs, so every answer
// written here or by a route carries each of them once; the page's own policy replaces the short one on the page
// (server/response_headers.ts, server/static.ts).
import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { selectAdapters, environmentOf, isLocalEnvironment } from "./adapters/index.ts";
import type { Adapters } from "./adapters/types.ts";
import { sendJson } from "./http_json.ts";
import { REPO_ROOT } from "./repo_root.ts";
import { readServerConfig, type ServerConfig } from "./config.ts";
import { createStaticServer, PAGE_FILE, type StaticServer } from "./static.ts";
import { setBaseHeaders } from "./response_headers.ts";
import {
  createPdfProof,
  createProofRunner,
  PDF_PROOF_PATH,
  type PdfProof,
  type ProofRunner,
} from "./pdf_proof.ts";
import { createPdfService, type PdfService } from "./pdf_maker.ts";
import {
  createSendPdf,
  createSendStopping,
  SEND_PDF_PATH,
  sendPdfReady,
  type SendStopping,
} from "./send_pdf.ts";
import { SendLimits } from "./send_limits.ts";
import { createShutdown, STOP_SIGNALS } from "./shutdown.ts";
import { addressCheck } from "./visitor_address.ts";

/** Where the build writes the site (scripts/build_web.ts). */
export const WEB_DIR = path.join(REPO_ROOT, "dist", "web");

/** The API's paths: matched before the front end and never answered by it, whatever the method. */
export const API_PATHS: ReadonlySet<string> = new Set(["/health", SEND_PDF_PATH]);

/** With PDF_PROOF=on only: how the visitor's address is found, in yes-or-no terms (server/visitor_address.ts). */
export const ADDRESS_CHECK_PATH = "/address-check";

export interface AppOptions {
  env?: NodeJS.ProcessEnv;
  port?: number;
  adapters?: Adapters;
  /** The built front end's directory (tests point it at a temporary build); default WEB_DIR. */
  webDir?: string;
  /** What one run of the PDF proof does (tests pass a stand-in; default: the real browser run). */
  pdfProofRun?: ProofRunner;
  /** What makes the send route's PDFs (tests pass a stand-in; default: the one real browser, in turn). */
  pdfService?: PdfService;
  /** Where the send route's one line per request goes (tests collect them; default: the log). */
  sendLog?: (line: string) => void;
}

export interface RunningApp {
  server: http.Server;
  adapters: Adapters;
  config: ServerConfig;
  /** The PDF proof, when PDF_PROOF=on; null otherwise. */
  pdfProof: PdfProof | null;
  /** What makes the send route's PDFs. No browser is started until one is asked for. */
  pdfService: PdfService;
  /** The send route's part in a stop: what the shutdown tells it, and what is in flight. */
  sending: SendStopping;
  /** The page's policy and the inline scripts it allows by hash; null where this server does not serve the page. */
  page: ServedPage | null;
  port: number;
  url: string;
  close(): Promise<void>;
}

/** What the server sends with the page: its Content-Security-Policy, and how many inline scripts that allows. */
export interface ServedPage {
  policy: string;
  inlineScripts: number;
}

/** How long an idle connection is kept, and how long a request's headers may take. */
export const KEEP_ALIVE_TIMEOUT_MS = 35_000;
export const HEADERS_TIMEOUT_MS = 40_000;

/** Answers 500 if nothing has been sent yet, else drops the connection: a handler's exception never escapes. */
function answerInternal(res: http.ServerResponse): void {
  if (res.headersSent) return void res.destroy();
  sendJson(res, 500, { error: { code: "INTERNAL", message: "the server could not answer this request" } });
}

export function createApp(opts: AppOptions = {}): {
  server: http.Server;
  adapters: Adapters;
  config: ServerConfig;
  pdfProof: PdfProof | null;
  pdfService: PdfService;
  sending: SendStopping;
  page: ServedPage | null;
} {
  const env = opts.env ?? process.env;
  const config = readServerConfig(env);
  const adapters = opts.adapters ?? selectAdapters(env);
  const web: StaticServer | null = config.serveWeb ? createStaticServer(opts.webDir ?? WEB_DIR) : null;
  // The proof's browser opens this server's own page: the port it is listening on, on this machine.
  const ownOrigin = (): string => {
    const addr = server.address();
    return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : config.port}`;
  };
  const pdfProof: PdfProof | null = config.pdfProof
    ? createPdfProof({
        origin: ownOrigin,
        run: opts.pdfProofRun ?? createProofRunner({ sandbox: config.send.pdf.sandbox }),
      })
    : null;
  // Outside a local environment the server sits behind the host's edge, which says who the visitor is.
  const behindEdge = !isLocalEnvironment(config.environment);
  const pdfService =
    opts.pdfService ??
    createPdfService({
      origin: ownOrigin,
      sandbox: config.send.pdf.sandbox,
      queueMax: config.send.pdf.queueMax,
      timeLimitMs: config.send.pdf.timeLimitMs,
    });
  const sending = createSendStopping();
  const sendPdf = createSendPdf({
    send: config.send,
    behindEdge,
    mail: adapters.mail,
    pdf: pdfService,
    limits: new SendLimits(config.send.limits),
    log: opts.sendLog,
    stopping: sending,
  });
  const route = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      // A request target the URL parser rejects ("GET //", "GET http://[") would otherwise stop the process.
      return sendJson(res, 400, {
        error: { code: "BAD_REQUEST_TARGET", message: "the request target is not a valid path" },
      });
    }
    if (req.method === "POST" && url.pathname === SEND_PDF_PATH)
      return void sendPdf(req, res).catch(() => answerInternal(res));
    if (req.method === "GET" && url.pathname === "/health")
      return sendJson(res, 200, {
        ok: true,
        environment: environmentOf(env),
        adapters: Object.fromEntries(
          Object.entries(adapters).map(([k, a]) => [k, { name: a.name, kind: a.kind }]),
        ),
        node: { version: process.version, arch: process.arch },
        // Whether POST /send-pdf can send (its switch, and a mail adapter that can deliver), and its browser.
        sendPdf: { route: sendPdfReady(config.send, adapters.mail) ? "on" : "off", ...pdfService.status() },
        // Read only: asking for /health never starts the proof.
        ...(pdfProof ? { pdfProof: pdfProof.status() } : {}),
      });
    if (pdfProof && req.method === "GET" && url.pathname === PDF_PROOF_PATH)
      return pdfProof.answer(res, url.searchParams.get("again") === "1");
    if (pdfProof && req.method === "GET" && url.pathname === ADDRESS_CHECK_PATH)
      return sendJson(res, 200, addressCheck(req, behindEdge, url.searchParams.get("probe")), {
        "cache-control": "no-store",
      });
    if (web && !API_PATHS.has(url.pathname) && web.handle(req, res, url.pathname)) return;
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: `${req.method} ${url.pathname}` } });
  };
  const server = http.createServer((req, res) => {
    // First, on every response: the three headers (server/response_headers.ts).
    setBaseHeaders(res);
    try {
      route(req, res);
    } catch {
      answerInternal(res);
    }
  });
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  const page: ServedPage | null = web
    ? { policy: web.pagePolicy, inlineScripts: web.pageInlineScripts }
    : null;
  return { server, adapters, config, pdfProof, pdfService, sending, page };
}

export async function startServer(opts: AppOptions = {}): Promise<RunningApp> {
  const { server, adapters, config, pdfProof, pdfService, sending, page } = createApp(opts);
  const port = opts.port ?? config.port;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, config.host, () => resolve());
  });
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    adapters,
    config,
    pdfProof,
    pdfService,
    sending,
    page,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    async close() {
      // A proof or a PDF in progress finishes first: its browser is still reading this server's page.
      await pdfProof?.close();
      await pdfService.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startServer()
    .then((app) => {
      // The server owns its shutdown from the moment it is listening (server/shutdown.ts).
      const shutdown = createShutdown({
        server: app.server,
        sending: app.sending,
        pdf: app.pdfService,
        exit: (code) => process.exit(code),
      });
      for (const signal of STOP_SIGNALS) process.on(signal, () => shutdown.begin(signal));
      const c = app.config;
      console.log(
        `captive-fit server on ${c.host}:${app.port} (${environmentOf(process.env)}; node ${process.version} ${process.arch})`,
      );
      // Which process this is, as the system numbers it: 1 means the host's stop signal comes straight to the
      // server; under `npm start` it is another number and npm hands the signal on.
      console.log(`process: pid ${process.pid}`);
      console.log(
        `front end: ${c.serveWeb ? `the readiness page (${PAGE_FILE}) served from ${path.relative(REPO_ROOT, WEB_DIR)}` : "not served (local, SEND_PDF off)"}`,
      );
      // A count only: the policy's hash is the page's, and is read on the response itself.
      console.log(
        `response headers: Referrer-Policy, X-Content-Type-Options and one Content-Security-Policy on every response${app.page ? `; the page's policy allows ${app.page.inlineScripts} inline script(s), each by its hash` : ""}`,
      );
      if (app.pdfProof)
        console.log(`pdf proof: on; GET ${PDF_PROOF_PATH} starts it when asked, nothing runs at start-up`);
      const l = c.send.limits;
      console.log(
        `send-pdf: ${sendPdfReady(c.send, app.adapters.mail) ? "on" : `off (SEND_PDF ${c.send.enabled ? "on" : "off"}; mail ${app.adapters.mail.reports})`}; limits ${l.perAddressPerHour} an hour per address, ${l.perRecipientPerDay} a day per recipient, ${l.totalPerDay} a day in all; browser sandbox ${c.send.pdf.sandbox ? "on" : "off"}`,
      );
      for (const a of Object.values(app.adapters)) console.log(`  ${a.seam}: ${a.name} [${a.kind}]`);
    })
    .catch((e: Error) => {
      console.error(`refused to start: ${e.message}`);
      process.exit(1);
    });
}
