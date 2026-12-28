// The built server as its own process, stopped by real signals. Each test starts the real start command
// (`node server/index.ts`, or `npm start` as the host starts it) on dist/web in a test environment with the mail
// stand-in, and sends it a signal:
//   - SIGTERM, SIGINT and SIGHUP with no browser open, SIGTERM and SIGINT with one open: the server exits with
//     code 0 within the bound, and no browser process it started is left;
//   - a send in flight at the signal either completes (200, exactly one message in the stand-in's mailbox) or is
//     refused by name (503 SERVER_STOPPING, no message): never half-sent, never sent twice;
//   - a second signal while a PDF is being made exits at once with 143, and no browser is left;
//   - the same through `npm start`, with the npm process's own exit status recorded: npm must not exit before the
//     server has finished, and must exit 0 after a clean stop;
//   - the same test body once more, started as Railpack starts the
//     host's start command: `/bin/bash -c "npm start"`. Both of these print the processes as the system lists
//     them before the signal, and whether the server logged its stop, before the assertions.
// These run on the Mac and on CI. Only Linux shows what the host's kind of shell does: Debian's and Ubuntu's sh
// stays as a process of its own between npm and a script that does not begin with `exec`, and the Mac's does not.
// Run `npm run build` first. A run needs the network (Google Fonts).
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB_DIR } from "../server/index.ts";
import { REPO_ROOT } from "../server/repo_root.ts";
import { PAGE_FILE } from "../server/static.ts";
import { SEND_PDF_PATH } from "../server/send_pdf.ts";
import { SHUTDOWN_BOUND_MS } from "../server/shutdown.ts";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Row {
  pid: number;
  ppid: number;
  command: string;
}

/** Every process on the machine: its id, its parent's and its command. */
function processes(): Row[] {
  return execFileSync("ps", ["-A", "-o", "pid=,ppid=,command="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
}

/** The processes started, at any depth, by `pid`. */
function descendants(pid: number): Row[] {
  const all = processes();
  const out: Row[] = [];
  const queue = [pid];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const row of all)
      if (row.ppid === parent) {
        out.push(row);
        queue.push(row.pid);
      }
  }
  return out;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The process `pid` and everything under it, as the system lists them, one line each. Browser processes are left
 * out (their command lines are long, and the tests count them elsewhere). A report, never an assertion.
 */
function processTree(pid: number): string {
  const rows = [...processes().filter((r) => r.pid === pid), ...descendants(pid)].filter(
    (r) => !/headless_shell/.test(r.command),
  );
  return rows.map((r) => `    pid ${r.pid} (parent ${r.ppid}): ${r.command.slice(0, 140)}`).join("\n");
}

/** Waits, a little, for every one of `pids` to be gone; returns those still alive. */
async function stillAlive(pids: readonly number[], withinMs = 3000): Promise<number[]> {
  const until = performance.now() + withinMs;
  let left = pids.filter(alive);
  while (left.length && performance.now() < until) {
    await sleep(100);
    left = left.filter(alive);
  }
  return left;
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** performance.now() at the exit. */
  at: number;
}

interface Started {
  /** The process this test started and signals: the server itself, npm, or the bash that starts npm. */
  child: ChildProcess;
  /** The server process: the same, or the one npm started. */
  serverPid: number;
  url: string;
  dataDir: string;
  exited: Promise<Exit>;
  output(): string;
  /** Every browser process this test saw under the server, so that none can be left behind unnoticed. */
  seen: Set<number>;
}

const started: Started[] = [];
afterEach(async () => {
  // Nothing a test started is left running, whatever the test did.
  for (const s of started.splice(0)) {
    const leftovers = [s.serverPid, ...descendants(s.child.pid!).map((r) => r.pid), s.child.pid!, ...s.seen];
    for (const pid of leftovers)
      if (alive(pid))
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone between the check and the signal
        }
  }
});

/**
 * Starts the built server: directly, through `npm start`, or as Railpack starts a start command of `npm start`
 * (its image's entry point is `/bin/bash -c`, with the start command as the one argument: railpack's
 * buildkit/convert.go).
 */
async function start(via: "node" | "npm" | "bash"): Promise<Started> {
  if (!existsSync(path.join(WEB_DIR, PAGE_FILE)))
    throw new Error("dist/web is missing: run npm run build first");
  const dataDir = mkdtempSync(path.join(tmpdir(), "captive-fit-shutdown-"));
  const env = {
    ...process.env,
    NODE_ENV: "test",
    ADAPTERS: "local",
    DATA_DIR: dataDir,
    PORT: "0",
    SEND_PDF: "on",
    // Off, as on the host: CI's machine cannot start Chromium's sandbox either.
    PDF_BROWSER_SANDBOX: "off",
    SEND_LIMIT_PER_ADDRESS_PER_HOUR: "100",
    SEND_LIMIT_PER_RECIPIENT_PER_DAY: "100",
  };
  const child =
    via === "npm"
      ? spawn("npm", ["start"], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] })
      : via === "bash"
        ? spawn("/bin/bash", ["-c", "npm start"], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] })
        : spawn(process.execPath, ["server/index.ts"], {
            cwd: REPO_ROOT,
            env,
            stdio: ["ignore", "pipe", "pipe"],
          });
  let output = "";
  child.stdout!.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr!.on("data", (d: Buffer) => (output += d.toString()));
  const exited = new Promise<Exit>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal, at: performance.now() })),
  );
  let port: number | null = null;
  for (let i = 0; i < 600 && port === null; i++) {
    const m = /captive-fit server on [^:\s]+:(\d+)/.exec(output);
    if (m) port = Number(m[1]);
    else await sleep(100);
  }
  if (port === null) {
    child.kill("SIGKILL");
    throw new Error(`the server did not start through ${via}:\n${output}`);
  }
  let serverPid = child.pid!;
  if (via !== "node") {
    const server = descendants(child.pid!).filter(
      (r) => /server\/index\.ts/.test(r.command) && /node/.test(r.command),
    );
    // npm starts the script through a shell, which may stay as a process of its own: the server is the last.
    if (!server.length) throw new Error(`no server process was found under npm:\n${output}`);
    serverPid = server[server.length - 1]!.pid;
  }
  const s: Started = {
    child,
    serverPid,
    url: `http://127.0.0.1:${port}`,
    dataDir,
    exited,
    output: () => output,
    seen: new Set(),
  };
  started.push(s);
  return s;
}

/** The server's browser processes now; each is remembered for the clean-up after the test. */
function browsersNow(s: Started): number[] {
  const pids = descendants(s.serverPid)
    .filter((r) => /headless_shell/.test(r.command))
    .map((r) => r.pid);
  for (const pid of pids) s.seen.add(pid);
  return pids;
}

const body = (to: string): string =>
  JSON.stringify({
    to,
    scenario: {
      id: "s1",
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
    contact: "captivefit@realtech.one",
  });

interface Answer {
  status: number;
  code?: string;
  ok?: boolean;
}

const send = (s: Started, to: string): Promise<Answer> =>
  fetch(s.url + SEND_PDF_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body(to),
  }).then(async (r) => ({ status: r.status, ...((await r.json()) as { code?: string; ok?: boolean }) }));

const mailbox = (s: Started): Array<{ to: string }> => {
  const file = path.join(s.dataDir, "mailbox.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { to: string });
};

const browserState = async (s: Started): Promise<string> =>
  ((await (await fetch(`${s.url}/health`)).json()) as { sendPdf: { browser: string } }).sendPdf.browser;

/** Waits until the server has a browser process: a PDF is being made, or is about to be. */
async function untilBrowser(s: Started): Promise<number[]> {
  for (let i = 0; i < 300; i++) {
    const pids = browsersNow(s);
    if (pids.length) return pids;
    await sleep(20);
  }
  throw new Error("the server started no browser");
}

/** The exit, or a failure if the process is still running well past the bound. */
async function exitWithinBound(s: Started, since: number): Promise<Exit & { ms: number }> {
  const exit = await Promise.race([s.exited, sleep(SHUTDOWN_BOUND_MS + 5000).then(() => null)]);
  if (!exit) throw new Error(`still running ${SHUTDOWN_BOUND_MS + 5000} ms after the signal:\n${s.output()}`);
  return { ...exit, ms: Math.round(exit.at - since) };
}

/** A send in flight at a stop: completed with exactly one message, or refused by name with none. Nothing else. */
function expectWholeOrRefused(answer: Answer, messages: number): "sent" | "refused" {
  if (answer.status === 200) {
    expect(answer.ok).toBe(true);
    expect(messages, "a send that was answered 200 is exactly one message").toBe(1);
    return "sent";
  }
  expect(answer, "a send that was not completed is refused by name").toMatchObject({
    status: 503,
    code: "SERVER_STOPPING",
  });
  expect(messages, "a send that was refused sent nothing").toBe(0);
  return "refused";
}

describe("the built server stops by its own rules", () => {
  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)(
    "with no browser open, %s: it exits 0 within the bound",
    async (signal) => {
      const s = await start("node");
      expect(await browserState(s)).toBe("closed");
      // The start-up line a check on the deployment reads: the server names its own process id.
      expect(s.output()).toContain(`process: pid ${s.child.pid}\n`);
      const t0 = performance.now();
      s.child.kill(signal);
      const exit = await exitWithinBound(s, t0);
      console.info(`${signal}, no browser: exit code ${exit.code}, signal ${exit.signal}, ${exit.ms} ms`);
      expect({ code: exit.code, signal: exit.signal }).toEqual({ code: 0, signal: null });
      expect(exit.ms).toBeLessThan(SHUTDOWN_BOUND_MS);
      expect(s.output()).toContain(`stopping on ${signal}: no new connections or sends; 0 send(s) in flight`);
      expect(s.output()).toContain("stopped: nothing left in flight");
    },
  );

  it.each(["SIGTERM", "SIGINT"] as const)(
    "with a browser open, %s: it exits 0 within the bound and leaves no browser process",
    async (signal) => {
      const s = await start("node");
      expect((await send(s, "owner@example.com")).status).toBe(200);
      expect(await browserState(s)).toBe("open");
      const browsers = browsersNow(s);
      expect(browsers.length, "browser processes while one is open").toBeGreaterThan(0);
      const t0 = performance.now();
      s.child.kill(signal);
      const exit = await exitWithinBound(s, t0);
      console.info(`${signal}, a browser open: exit code ${exit.code}, signal ${exit.signal}, ${exit.ms} ms`);
      // Before this fix: on SIGTERM the server did not exit at all, and on SIGINT it exited 130 at once.
      expect({ code: exit.code, signal: exit.signal }).toEqual({ code: 0, signal: null });
      expect(exit.ms).toBeLessThan(SHUTDOWN_BOUND_MS);
      expect(await stillAlive(browsers), "browser processes left behind").toEqual([]);
    },
  );

  it("a send in flight at SIGTERM completes or is refused by name: never half-sent, never sent twice", async () => {
    const s = await start("node");
    const pending = send(s, "owner@example.com");
    const browsers = await untilBrowser(s);
    const t0 = performance.now();
    s.child.kill("SIGTERM");
    const answer = await pending;
    const exit = await exitWithinBound(s, t0);
    const outcome = expectWholeOrRefused(answer, mailbox(s).length);
    console.info(`a send in flight at SIGTERM: ${outcome}; exit code ${exit.code}, ${exit.ms} ms`);
    expect({ code: exit.code, signal: exit.signal }).toEqual({ code: 0, signal: null });
    expect(exit.ms).toBeLessThan(SHUTDOWN_BOUND_MS);
    expect(await stillAlive([...browsers, ...s.seen]), "browser processes left behind").toEqual([]);
    // The mailbox has not grown since: nothing was sent after the answer, or after the exit.
    expect(mailbox(s).length).toBe(outcome === "sent" ? 1 : 0);
  });

  it("a second SIGTERM while a PDF is being made exits at once with 143 and leaves no browser process", async () => {
    const s = await start("node");
    const pending = send(s, "owner@example.com").then(
      (a) => a,
      () => null,
    );
    const browsers = await untilBrowser(s);
    s.child.kill("SIGTERM");
    await sleep(40);
    const t0 = performance.now();
    s.child.kill("SIGTERM");
    const exit = await exitWithinBound(s, t0);
    console.info(`a second SIGTERM: exit code ${exit.code}, signal ${exit.signal}, ${exit.ms} ms after it`);
    expect({ code: exit.code, signal: exit.signal }).toEqual({ code: 143, signal: null });
    expect(exit.ms).toBeLessThan(2000);
    expect(await stillAlive([...browsers, ...s.seen]), "browser processes left behind").toEqual([]);
    // The send was cut off by the second signal, or had been answered. Either way it was not sent twice.
    await pending;
    expect(mailbox(s).length).toBeLessThanOrEqual(1);
  });
});

// Two cases of one test. The first is the test as it was, title and assertions. The second starts the same thing
// as Railpack starts the host's start command, and runs the same body.
describe.each([
  {
    via: "npm",
    title: "the same through npm start, as the host starts it",
    how: "npm start",
    who: "npm",
  },
  {
    via: "bash",
    title: 'the same again, started as Railpack starts that command: /bin/bash -c "npm start"',
    how: '/bin/bash -c "npm start"',
    who: "the started process",
  },
] as const)("$title", ({ via, how, who }) => {
  it("SIGTERM to the npm process, a send in flight: the send completes or is refused by name, no browser is left, npm does not leave before the server and exits 0", async () => {
    const s = await start(via);
    // Printed before any assertion, so that a failure still shows what stood between the signal and the server.
    console.info(
      `${how}: the server is pid ${s.serverPid}; the processes before the signal, as the system lists them:\n` +
        processTree(s.child.pid!),
    );
    expect(s.serverPid, "the server is a process of its own under npm").not.toBe(s.child.pid);
    const pending = send(s, "owner@example.com");
    const browsers = await untilBrowser(s);
    // Whether the server was still running at the moment npm itself exited.
    let serverOutlivedNpm: boolean | null = null;
    s.child.on("exit", () => {
      serverOutlivedNpm = alive(s.serverPid);
    });
    const t0 = performance.now();
    s.child.kill("SIGTERM");
    const answer = await pending;
    const exit = await exitWithinBound(s, t0);
    const outcome = expectWholeOrRefused(answer, mailbox(s).length);
    const serverLeft = await stillAlive([s.serverPid], SHUTDOWN_BOUND_MS);
    console.info(
      `${how}, SIGTERM to ${who}, a send in flight: ${outcome}; npm's own exit status: code ${exit.code}, ` +
        `signal ${exit.signal}, ${exit.ms} ms after the signal; the server was ` +
        `${serverOutlivedNpm ? "STILL RUNNING" : "gone"} when npm exited; the server ` +
        `${s.output().includes("stopping on SIGTERM") ? "logged" : "DID NOT LOG"} that it was stopping on SIGTERM`,
    );
    expect(serverLeft, "the server process is gone").toEqual([]);
    expect(await stillAlive([...browsers, ...s.seen]), "browser processes left behind").toEqual([]);
    expect(mailbox(s).length).toBe(outcome === "sent" ? 1 : 0);
    expect(s.output()).toContain("stopping on SIGTERM");
    // The two things that would make a normal teardown look like a crash, or cut the server off mid-stop.
    expect(serverOutlivedNpm, "npm exited before the server had finished").toBe(false);
    expect({ code: exit.code, signal: exit.signal }, "npm's own exit status after a clean stop").toEqual({
      code: 0,
      signal: null,
    });
  });
});
