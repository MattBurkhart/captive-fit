// The stand-in guard: no stand-in is selected outside a local environment.
import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { selectAdapters, StandInRefusedError, environmentOf } from "../server/adapters/index.ts";
import { createApp } from "../server/index.ts";
import { AdapterNotConfiguredError } from "../server/adapters/none.ts";
import type { ReportMessage } from "../server/adapters/types.ts";

const dataDir = () => mkdtempSync(path.join(tmpdir(), "captive-fit-adapters-"));

describe("stand-in guard", () => {
  it("selects the mail stand-in locally and in test", () => {
    for (const NODE_ENV of ["", "development", "test"]) {
      const a = selectAdapters({ NODE_ENV }, { dataDir: dataDir() });
      expect(Object.values(a).map((x) => [x.seam, x.kind])).toEqual([["mail", "stand-in"]]);
    }
  });

  it("refuses to start with a stand-in in production and in staging", () => {
    for (const NODE_ENV of ["production", "staging"]) {
      expect(environmentOf({ NODE_ENV })).toBe(NODE_ENV);
      expect(() => selectAdapters({ NODE_ENV }, { dataDir: dataDir() })).toThrow(StandInRefusedError);
      expect(() => createApp({ env: { NODE_ENV }, port: 0 })).toThrow(StandInRefusedError);
    }
  });

  it("names the stand-in it refused", () => {
    try {
      selectAdapters({ NODE_ENV: "production" }, { dataDir: dataDir() });
      throw new Error("did not refuse");
    } catch (e) {
      expect(e).toBeInstanceOf(StandInRefusedError);
      expect((e as StandInRefusedError).standIns.map((s) => s.seam)).toEqual(["mail"]);
    }
  });

  it("ADAPTERS=none starts outside local with no mail adapter, and a call to it throws by name", async () => {
    for (const NODE_ENV of ["production", "staging", "test"]) {
      const a = selectAdapters({ NODE_ENV, ADAPTERS: "none" });
      expect(Object.values(a).map((x) => [x.seam, x.kind])).toEqual([["mail", "none"]]);
      expect(a.mail.reports).toBe("not configured");
      await expect(async () => a.mail.sendReport({} as ReportMessage)).rejects.toThrow(
        AdapterNotConfiguredError,
      );
    }
    for (const ADAPTERS of ["elsewhere", "host"])
      expect(() => selectAdapters({ ADAPTERS })).toThrow('ADAPTERS must be "local" or "none"');
  });

  it("the stand-in works locally: an emailed PDF is written to the mailbox file, and nothing is sent", async () => {
    const dir = dataDir();
    const a = selectAdapters({ NODE_ENV: "test" }, { dataDir: dir });
    const outcome = await a.mail.sendReport({
      from: "Sender <sender@example.test>",
      to: "someone@example.test",
      bcc: "copy@example.test",
      replyTo: "reply@example.test",
      subject: "a subject",
      text: "a text",
      attachment: { filename: "a.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1.4\n") },
    });
    expect(outcome).toEqual({ ok: true });
    expect(a.mail.name).toContain("mailbox.jsonl");
    const lines = readFileSync(path.join(dir, "mailbox.jsonl"), "utf8").trim().split("\n");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      kind: "report",
      to: "someone@example.test",
      attachment: { filename: "a.pdf", bytes: 9 },
    });
  });
});
