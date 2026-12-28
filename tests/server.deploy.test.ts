// The server's settings from the environment (PORT, HOST), the site served from the API's origin in
// production (a temporary build: the readiness page, byte for byte and no-cache, at / and
// at every path with no file extension), the start-up refusal for an invalid value, and
// /health as the host's health check (fast).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp, startServer, type RunningApp } from "../server/index.ts";
import { ConfigError, DEFAULT_PORT, readServerConfig } from "../server/config.ts";
import { CACHE_NONE, PAGE_FILE, WebBuildMissingError } from "../server/static.ts";
import { REPO_ROOT } from "../server/repo_root.ts";

/** The readiness page as the repository holds it; the build copies it to the web directory unchanged. */
const PAGE_SOURCE = path.join(REPO_ROOT, "public", PAGE_FILE);
const PAGE_BYTES = readFileSync(PAGE_SOURCE);

/** A temporary build: the page, as the build copies it. */
function tempBuild(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "captive-fit-web-"));
  copyFileSync(PAGE_SOURCE, path.join(dir, PAGE_FILE));
  return dir;
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("settings from the environment", () => {
  it("defaults: locally 8787 on 127.0.0.1, no static serving", () => {
    const c = readServerConfig({});
    expect(c).toMatchObject({ environment: "local", port: DEFAULT_PORT, host: "127.0.0.1", serveWeb: false });
    expect(DEFAULT_PORT).toBe(8787);
  });

  it("production and staging: 0.0.0.0 and the front end served", () => {
    for (const NODE_ENV of ["production", "staging"]) {
      const c = readServerConfig({ NODE_ENV });
      expect(c).toMatchObject({ host: "0.0.0.0", serveWeb: true });
    }
    expect(readServerConfig({ NODE_ENV: "production", HOST: "::" }).host).toBe("::");
  });

  it("reads PORT", () => {
    expect(readServerConfig({ PORT: "8790" }).port).toBe(8790);
  });

  it("an invalid value is refused by name, never defaulted", () => {
    for (const value of ["70000", "http"]) {
      let caught: unknown;
      try {
        readServerConfig({ PORT: value });
      } catch (e) {
        caught = e;
      }
      expect(caught, `PORT=${value}`).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).variable).toBe("PORT");
      expect((caught as ConfigError).message).toContain("PORT must be");
      expect((caught as ConfigError).message).toContain(`"${value}"`);
    }
  });

  it("the server listens on PORT from the environment", async () => {
    const port = await freePort();
    const app = await startServer({ env: { NODE_ENV: "test", PORT: String(port) } });
    try {
      expect(app.port).toBe(port);
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      expect(r.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("an invalid PORT fails at start-up with a plain message (the real start command)", () => {
    const run = spawnSync(process.execPath, ["server/index.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: "test", PORT: "http" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr.trim()).toBe('refused to start: PORT must be an integer from 0 to 65535 (got "http")');
  });

  it("production with no built front end refuses to start, by name", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "captive-fit-noweb-"));
    expect(() =>
      createApp({ env: { NODE_ENV: "production", ADAPTERS: "none" }, port: 0, webDir: empty }),
    ).toThrow(WebBuildMissingError);
  });
});

describe("production: the built front end from the API's origin", () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await startServer({
      port: 0,
      webDir: tempBuild(),
      env: { NODE_ENV: "production", ADAPTERS: "none" },
    });
  });
  afterAll(async () => {
    await app.close();
  });

  it("serves the readiness page, byte for byte and no-cache, at / and at every path with no file extension", async () => {
    for (const route of ["/", "/any-path", "/any-path?with=a-query", "/a/deeper/path", "/readiness.html"]) {
      const r = await fetch(app.url + route);
      expect(r.status, route).toBe(200);
      expect(r.headers.get("content-type"), route).toBe("text/html; charset=utf-8");
      expect(r.headers.get("cache-control"), route).toBe(CACHE_NONE);
      const body = Buffer.from(await r.arrayBuffer());
      expect(body.equals(PAGE_BYTES), `${route} is the page's exact bytes`).toBe(true);
    }
    const head = await fetch(app.url + "/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(PAGE_BYTES.length));
    expect(head.headers.get("cache-control")).toBe(CACHE_NONE);
  });

  it("a method other than GET or HEAD on a page path is the API's 404, not the page", async () => {
    const r = await fetch(`${app.url}/any-path`, { method: "POST", body: "{}" });
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
  });

  it("POST /send-pdf is the send route: with its switch off (the default) it answers 503 SEND_DISABLED, by name", async () => {
    // The route's own tests are tests/server.send_pdf.test.ts.
    const r = await fetch(`${app.url}/send-pdf`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(r.status).toBe(503);
    expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(((await r.json()) as { code: string }).code).toBe("SEND_DISABLED");
  });

  it("a missing file is a 404; a path cannot leave the build", async () => {
    expect((await fetch(`${app.url}/missing.js`)).status).toBe(404);
    expect((await fetch(`${app.url}/index.html`)).status).toBe(404);
    expect((await fetch(`${app.url}/%2e%2e/%2e%2e/package.json`)).status).toBe(404);
  });

  it("/health is the health check: a fast 200", async () => {
    const t0 = performance.now();
    const h = await fetch(`${app.url}/health`);
    const ms = performance.now() - t0;
    expect(h.status).toBe(200);
    const body = (await h.json()) as {
      ok: boolean;
      environment: string;
      adapters: Record<string, { kind: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.environment).toBe("production");
    expect(Object.entries(body.adapters).map(([seam, a]) => [seam, a.kind])).toEqual([["mail", "none"]]);
    expect(ms).toBeLessThan(250);
  });
});
