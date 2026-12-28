// Server hardening: a request target the URL parser rejects is a 400, never a stopped process.
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type RunningApp } from "../server/index.ts";

/** Sends raw bytes on a fresh socket and resolves to everything the server wrote before closing (or 2 s). */
function rawRequest(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(text));
    let got = "";
    sock.on("data", (d) => (got += d.toString("latin1")));
    sock.on("error", reject);
    sock.on("close", () => resolve(got));
    setTimeout(() => {
      sock.destroy();
      resolve(got);
    }, 2_000);
  });
}

describe("a request target the URL parser rejects", () => {
  let app: RunningApp;
  beforeAll(async () => {
    app = await startServer({ port: 0, env: { NODE_ENV: "test" } });
  });
  afterAll(async () => {
    await app.close();
  });

  it("GET // and GET http://[ on a raw socket are each a 400 BAD_REQUEST_TARGET, and the server keeps answering", async () => {
    for (const target of ["//", "http://["]) {
      const reply = await rawRequest(
        app.port,
        `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      );
      expect(reply.split("\r\n")[0], target).toBe("HTTP/1.1 400 Bad Request");
      expect(reply).toContain('"code":"BAD_REQUEST_TARGET"');
    }
    const h = await fetch(`${app.url}/health`);
    expect(h.status).toBe(200);
  });
});
