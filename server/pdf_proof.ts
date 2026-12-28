// The PDF proof: whether a headless browser can make the PDF on the host, and what it costs in memory.
//
// Off unless PDF_PROOF=on, which only staging accepts: production and a local environment refuse to start with it
// (server/config.ts). Nothing runs at start-up: the first
// GET /pdf-proof.pdf starts one run and answers 202 at once; the result is then shown at GET /health, and the same
// address then answers with the PDF the run made. A run is started at most once per process unless it is asked for
// again (GET /pdf-proof.pdf?again=1), never two at a time, and at most PROOF_MAX_RUNS times per process. The state
// lives in memory only: a process that is killed and restarted comes back as "not run" and runs nothing.
//
// One run: the browser is launched with its sandbox as PDF_BROWSER_SANDBOX says (one fixed setting, never tried
// both ways: where the host runs the server as root it must be off), the two characters the page draws
// its marks with are checked for a glyph (one line per character in the result, with the check's own cross-check
// beside them; PDF_GLYPH_MISSING or PDF_GLYPH_CHECK_UNSURE fails the run), then the site's own page makes PROOF_RENDERS PDFs one after another from
// one fixed example scenario, as the send route makes them (both typefaces required), while memory is
// sampled. The scenario is the repository's own: no visitor's figure, name or address is involved, so the result
// and the log line carry measurements only.
import { readdirSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import type { Browser } from "playwright-core";
import { sendJson } from "./http_json.ts";
import {
  codePointName,
  glyphCheck,
  glyphCheckUnsure,
  GLYPH_REFERENCES,
  launchBrowser,
  PAGE_TYPEFACES,
  PdfError,
  renderPdf,
  REQUIRED_GLYPHS,
  type FontReport,
} from "./pdf_maker.ts";

export const PDF_PROOF_PATH = "/pdf-proof.pdf";
export const PROOF_RENDERS = 5;
export const PROOF_MAX_RUNS = 10;
export const PROOF_TIME_LIMIT_MS = 120_000;
export const PROOF_LAUNCH_TIME_LIMIT_MS = 30_000;
export const PROOF_RENDER_TIME_LIMIT_MS = 30_000;
const SAMPLE_EVERY_MS = 250;

/** An example of what the page sends, as the proof's scenario (figures in thousands of dollars). */
export const PROOF_SCENARIO = Object.freeze({
  id: "pdf-proof",
  savedAt: "",
  name: "",
  company: "",
  home: "TX",
  prem: 1000,
  comfort: 2500,
  upkeep: 75,
  paid: Object.freeze({ GL: 60, WC: 50, Property: 75 }),
  seq: Object.freeze(["typical", "typical", "bad", "typical", "typical"]),
});
/** The contact the page prints by default: its own reply address. */
export const PROOF_CONTACT = "captivefit@realtech.one";

export interface MemoryPoint {
  /** Everything in the container (the cgroup's own figure), in MB; null where it cannot be read. */
  containerMb: number | null;
  /** The part of it that is not file cache (the cgroup's "anon"), in MB. */
  containerAnonMb: number | null;
  /** This server process (resident), in MB. */
  serverMb: number;
  /** The browser's processes together, in MB; null where they cannot be read. */
  browserMb: number | null;
  browserProcesses: number | null;
}

export interface ProofGlyphs {
  /** One line per character the page draws its marks with. "cannot tell": the cross-check did not agree. */
  characters: Record<string, "has a glyph" | "no glyph" | "cannot tell">;
  /** The check's own cross-check: its two references, and whether this machine drew them alike. */
  crossCheck: "agree" | "differ";
  references: string[];
  /** The characters checked, and those with no glyph (null where the check cannot tell). */
  checked: string[];
  missing: string[] | null;
}

export interface ProofResult {
  ok: boolean;
  failure: { code: string; message: string } | null;
  startedAt: string;
  totalMs: number;
  host: { platform: string; arch: string; node: string; os: string | null; uid: number | null };
  browser: {
    version: string | null;
    launchMs: number | null;
    /** The fixed setting the browser was launched with (PDF_BROWSER_SANDBOX). */
    sandbox: "on" | "off";
  };
  /** The glyph check on this machine (server/pdf_maker.ts glyphCheck); null if the browser never started. */
  glyphs: ProofGlyphs | null;
  renders: Array<{ ms: number; pages: number; bytes: number }>;
  fonts: FontReport | null;
  requests: { allowed: Record<string, number>; blocked: Record<string, number> };
  memory: {
    unit: "MB";
    limitMb: number | null;
    /** The container's highest total since it started, as the cgroup keeps it. */
    containerLifetimePeakMb: number | null;
    /** How the browser's processes were measured: proportional (pss) where the kernel gives it, else resident. */
    browserMeasure: "pss" | "rss" | null;
    atRest: MemoryPoint;
    browserIdle: MemoryPoint | null;
    /** The highest of each figure seen while the PDFs were made (each its own peak). */
    peak: MemoryPoint;
    afterClose: MemoryPoint | null;
    notes: string[];
  };
}

export type ProofRunner = (origin: string) => Promise<{ result: ProofResult; pdf: Buffer | null }>;

// ---- memory ----

const MB = 1024 * 1024;
const mb = (bytes: number): number => Math.round((bytes / MB) * 10) / 10;

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readBytes(files: readonly string[]): number | null {
  for (const f of files) {
    const text = readText(f)?.trim();
    if (text && /^[0-9]+$/.test(text)) return Number(text);
  }
  return null;
}

/** One named figure, in bytes, from a cgroup's memory.stat (v2 "anon", v1 "rss"). */
function statBytes(names: readonly string[]): number | null {
  const text = readText("/sys/fs/cgroup/memory.stat") ?? readText("/sys/fs/cgroup/memory/memory.stat");
  if (!text) return null;
  for (const line of text.split("\n")) {
    const [name, value] = line.split(" ");
    if (name && names.includes(name) && value && /^[0-9]+$/.test(value)) return Number(value);
  }
  return null;
}

const CGROUP_CURRENT = ["/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"];
const CGROUP_PEAK = ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"];
const CGROUP_LIMIT = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"];

interface BrowserMemory {
  bytes: number;
  processes: number;
  measure: "pss" | "rss";
}

/** The browser's processes: this process's descendants whose command line names the headless shell. Linux only. */
function browserMemory(): BrowserMemory | null {
  if (process.platform !== "linux") return null;
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((d) => /^[0-9]+$/.test(d));
  } catch {
    return null;
  }
  const children = new Map<number, number[]>();
  for (const pid of pids) {
    const stat = readText(`/proc/${pid}/stat`);
    if (!stat) continue;
    // "pid (command) state ppid …": the command may hold spaces and brackets, so read after the last ")".
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (!Number.isInteger(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), Number(pid)]);
  }
  let bytes = 0;
  let processes = 0;
  let measure: "pss" | "rss" = "pss";
  const queue = [...(children.get(process.pid) ?? [])];
  while (queue.length) {
    const pid = queue.shift()!;
    queue.push(...(children.get(pid) ?? []));
    const command = readText(`/proc/${pid}/cmdline`) ?? "";
    if (!/headless_shell|chrom/i.test(command)) continue;
    const pss = /^Pss:\s+([0-9]+) kB/m.exec(readText(`/proc/${pid}/smaps_rollup`) ?? "");
    const rss = /^VmRSS:\s+([0-9]+) kB/m.exec(readText(`/proc/${pid}/status`) ?? "");
    if (pss) bytes += Number(pss[1]) * 1024;
    else if (rss) {
      bytes += Number(rss[1]) * 1024;
      measure = "rss";
    } else continue;
    processes++;
  }
  return { bytes, processes, measure };
}

function samplePoint(): { point: MemoryPoint; measure: "pss" | "rss" | null } {
  const container = readBytes(CGROUP_CURRENT);
  const anon = statBytes(["anon", "rss"]);
  const browser = browserMemory();
  return {
    point: {
      containerMb: container === null ? null : mb(container),
      containerAnonMb: anon === null ? null : mb(anon),
      serverMb: mb(process.memoryUsage().rss),
      browserMb: browser ? mb(browser.bytes) : null,
      browserProcesses: browser ? browser.processes : null,
    },
    measure: browser ? browser.measure : null,
  };
}

const higher = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.max(a, b);

function peakOf(a: MemoryPoint, b: MemoryPoint): MemoryPoint {
  return {
    containerMb: higher(a.containerMb, b.containerMb),
    containerAnonMb: higher(a.containerAnonMb, b.containerAnonMb),
    serverMb: Math.max(a.serverMb, b.serverMb),
    browserMb: higher(a.browserMb, b.browserMb),
    browserProcesses: higher(a.browserProcesses, b.browserProcesses),
  };
}

// ---- one run ----

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The first lines of an error's message, cut short: a browser's launch error names what it is missing. */
const COLOUR_CODES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function shortMessage(e: unknown, max = 600): string {
  const text = String((e as Error)?.message ?? e).replace(COLOUR_CODES, "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function osName(): string | null {
  const pretty = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(readText("/etc/os-release") ?? "");
  return pretty ? pretty[1]! : null;
}

/** One measured run against the server's own origin. Never throws: a failure is in the result, by name. */
export const createProofRunner =
  (opts: {
    sandbox: boolean;
    /** The glyph check's two references (tests pass a pair that differs, to show the run failing closed). */
    glyphReferences?: readonly [number, number];
  }): ProofRunner =>
  (origin) =>
    runPdfProof(origin, opts.sandbox, opts.glyphReferences ?? GLYPH_REFERENCES);

async function runPdfProof(
  origin: string,
  sandbox: boolean,
  references: readonly [number, number],
): Promise<{ result: ProofResult; pdf: Buffer | null }> {
  const t0 = performance.now();
  const first = samplePoint();
  const result: ProofResult = {
    ok: false,
    failure: null,
    startedAt: new Date().toISOString(),
    totalMs: 0,
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      os: osName(),
      uid: typeof process.getuid === "function" ? process.getuid() : null,
    },
    browser: { version: null, launchMs: null, sandbox: sandbox ? "on" : "off" },
    glyphs: null,
    renders: [],
    fonts: null,
    requests: { allowed: {}, blocked: {} },
    memory: {
      unit: "MB",
      limitMb: null,
      containerLifetimePeakMb: null,
      browserMeasure: first.measure,
      atRest: first.point,
      browserIdle: null,
      peak: first.point,
      afterClose: null,
      notes: [],
    },
  };
  const memory = result.memory;
  const sample = (): MemoryPoint => {
    const s = samplePoint();
    memory.peak = peakOf(memory.peak, s.point);
    memory.browserMeasure = s.measure ?? memory.browserMeasure;
    return s.point;
  };
  const sampler = setInterval(sample, SAMPLE_EVERY_MS);
  // Held in one object: the work below fills it in, and the code after the race reads it.
  const held: { browser: Browser | null; pdf: Buffer | null; stopped: boolean } = {
    browser: null,
    pdf: null,
    stopped: false,
  };
  let timer: NodeJS.Timeout | undefined;

  const work = async (): Promise<void> => {
    let browser: Browser;
    try {
      const l0 = performance.now();
      browser = held.browser = await launchBrowser({ sandbox, timeoutMs: PROOF_LAUNCH_TIME_LIMIT_MS });
      result.browser.launchMs = Math.round(performance.now() - l0);
    } catch (e) {
      // No second try with the sandbox the other way: the setting is one fixed choice.
      result.failure ??= { code: "BROWSER_LAUNCH_FAILED", message: shortMessage(e) };
      return;
    }
    if (held.stopped) return;
    result.browser.version = browser.version();
    const found = await glyphCheck(browser, REQUIRED_GLYPHS, references);
    const lines: ProofGlyphs["characters"] = {};
    for (const cp of REQUIRED_GLYPHS)
      lines[codePointName(cp)] =
        found.crossCheck === "differ"
          ? "cannot tell"
          : found.missing.includes(cp)
            ? "no glyph"
            : "has a glyph";
    result.glyphs = {
      characters: lines,
      crossCheck: found.crossCheck,
      references: references.map(codePointName),
      checked: REQUIRED_GLYPHS.map(codePointName),
      missing: found.missing ? found.missing.map(codePointName) : null,
    };
    // As the send route refuses: where the check cannot tell, and where it can and a mark has no glyph.
    if (found.crossCheck === "differ") throw glyphCheckUnsure(references);
    if (found.missing.length)
      throw new PdfError(
        "PDF_GLYPH_MISSING",
        `no font on this machine holds ${found.missing.map(codePointName).join(" and ")}`,
      );
    await sleep(400);
    memory.browserIdle = sample();
    for (let i = 0; i < PROOF_RENDERS; i++) {
      if (held.stopped) return;
      const r0 = performance.now();
      const made = await renderPdf(browser, {
        origin,
        scenario: PROOF_SCENARIO,
        contact: PROOF_CONTACT,
        timeoutMs: PROOF_RENDER_TIME_LIMIT_MS,
        requireTypefaces: PAGE_TYPEFACES,
        onRequest(host, allowed) {
          const tally = allowed ? result.requests.allowed : result.requests.blocked;
          tally[host] = (tally[host] ?? 0) + 1;
        },
      });
      result.renders.push({
        ms: Math.round(performance.now() - r0),
        pages: made.pages,
        bytes: made.pdf.length,
      });
      result.fonts = made.fonts;
      held.pdf = made.pdf;
      sample();
    }
    if (!held.stopped) result.ok = true;
  };

  const running = work().catch((e: unknown) => {
    // Past the time limit the browser is closed under the work, and the limit is the failure to report.
    result.failure ??=
      e instanceof PdfError
        ? { code: e.code, message: e.message }
        : { code: "PROOF_FAILED", message: shortMessage(e) };
  });
  await Promise.race([
    running,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        result.failure ??= {
          code: "PROOF_TIME_LIMIT",
          message: `the proof did not finish within ${PROOF_TIME_LIMIT_MS} ms`,
        };
        resolve();
      }, PROOF_TIME_LIMIT_MS);
    }),
  ]);
  clearTimeout(timer);
  // Closing the browser ends whatever is still running in it; only then is the run over. A launch that was still
  // under way when the time ran out finishes first, and its browser is closed too.
  held.stopped = true;
  await held.browser?.close().catch(() => undefined);
  await running;
  await held.browser?.close().catch(() => undefined);
  if (result.failure) result.ok = false;
  if (held.browser) {
    await sleep(500);
    memory.afterClose = sample();
  }
  clearInterval(sampler);

  const limit = readBytes(CGROUP_LIMIT);
  // A cgroup with no limit says "max" (v2) or a number far larger than any machine (v1).
  memory.limitMb = limit === null || limit > 2 ** 50 ? null : mb(limit);
  const lifetime = readBytes(CGROUP_PEAK);
  memory.containerLifetimePeakMb = lifetime === null ? null : mb(lifetime);
  if (memory.atRest.containerMb === null)
    memory.notes.push("the container's own memory figures could not be read here");
  if (memory.peak.browserMb === null)
    memory.notes.push(
      process.platform === "linux"
        ? "the browser's processes could not be read"
        : "the browser's processes are measured on Linux only",
    );
  result.totalMs = Math.round(performance.now() - t0);
  return { result, pdf: result.ok ? held.pdf : null };
}

/** One plain line for the log: measurements only. */
export function proofLogLine(result: ProofResult): string {
  if (!result.ok)
    return `pdf proof: FAILED (${result.failure?.code ?? "unknown"}) after ${result.totalMs} ms; see /health`;
  const slowest = Math.max(...result.renders.map((r) => r.ms));
  const m = result.memory;
  const fig = (v: number | null): string => (v === null ? "not read" : `${v} MB`);
  return (
    `pdf proof: ok, ${result.renders.length} PDFs of 2 pages, launch ${result.browser.launchMs} ms, ` +
    `slowest PDF ${slowest} ms, sandbox ${result.browser.sandbox}, check marks have glyphs (cross-check ${result.glyphs?.crossCheck ?? "not run"}), ` +
    `container peak ${fig(m.peak.containerMb)} of ${fig(m.limitMb)}, browser peak ${fig(m.peak.browserMb)}, ` +
    `server ${fig(m.peak.serverMb)}`
  );
}

// ---- on request, once ----

export type ProofState = "not run" | "running" | "done";

export interface PdfProofStatus {
  state: ProofState;
  /** Runs started in this process. */
  runs: number;
  path: string;
  /** The last finished run. */
  result: ProofResult | null;
}

export interface PdfProofOptions {
  /** The server's own origin, read when a run starts (the server is listening by then). */
  origin: () => string;
  /** What one run does: createProofRunner, or a test's stand-in. */
  run: ProofRunner;
  log?: (line: string) => void;
}

export interface PdfProof {
  status(): PdfProofStatus;
  /** Starts a run if none is running and (none has run yet, or `again`); says what happened. */
  start(again: boolean): "started" | "running" | "done" | "limit";
  /** Answers GET /pdf-proof.pdf. */
  answer(res: ServerResponse, again: boolean): void;
  /** Waits for a run in progress. */
  close(): Promise<void>;
}

const PLAIN = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };

export function createPdfProof(opts: PdfProofOptions): PdfProof {
  const run = opts.run;
  const log = opts.log ?? ((line: string) => console.log(line));
  let runs = 0;
  let current: Promise<void> | null = null;
  let result: ProofResult | null = null;
  let pdf: Buffer | null = null;

  const state = (): ProofState => (current ? "running" : runs === 0 ? "not run" : "done");

  const start: PdfProof["start"] = (again) => {
    if (current) return "running";
    if (runs > 0 && !again) return "done";
    if (runs >= PROOF_MAX_RUNS) return "limit";
    runs++;
    current = run(opts.origin())
      .then((made) => {
        result = made.result;
        pdf = made.result.ok ? made.pdf : null;
        log(proofLogLine(made.result));
      })
      .catch(() => {
        // The real run never throws; a runner that does leaves no result to show but must not stop the server.
        result = null;
        pdf = null;
        log("pdf proof: FAILED (the run itself threw); see /health");
      })
      .finally(() => {
        current = null;
      });
    return "started";
  };

  return {
    status: () => ({ state: state(), runs, path: PDF_PROOF_PATH, result }),
    start,
    answer(res, again) {
      const outcome = start(again);
      if (outcome === "started" || outcome === "running") {
        res.writeHead(202, PLAIN);
        res.end(
          "The PDF proof is running. It takes about half a minute.\n" +
            "Its measurements will be at /health. Reload this address then to see the PDF it made.\n",
        );
        return;
      }
      if (outcome === "limit")
        return sendJson(
          res,
          429,
          {
            error: {
              code: "PDF_PROOF_RUN_LIMIT",
              message: `the proof has run ${PROOF_MAX_RUNS} times in this process`,
            },
          },
          { "cache-control": "no-store" },
        );
      if (result?.ok && pdf) {
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-length": pdf.length,
          "content-disposition": 'inline; filename="pdf-proof.pdf"',
          "cache-control": "no-store",
        });
        res.end(pdf);
        return;
      }
      sendJson(
        res,
        500,
        {
          error: {
            code: result?.failure?.code ?? "PROOF_FAILED",
            message: "the proof did not make a PDF; its result is at /health",
          },
        },
        { "cache-control": "no-store" },
      );
    },
    async close() {
      await current;
    },
  };
}
