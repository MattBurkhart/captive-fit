// The readiness page and the six prototype scripts that came with it are held byte for byte. readiness.sha256
// (shasum -c form, at the repository's root) records each file's sha256. A change to the page is the whole file
// replaced by pull request with its line there updated, never an edit, with one exception: by the owner's ruling of
// 27 December 2026 the page may also be cleaned of comments under the committed proof, and its line updated with
// it. No browser: file hashes only.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../server/repo_root.ts";

const recorded = readFileSync(path.join(REPO_ROOT, "readiness.sha256"), "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (!m) throw new Error(`readiness.sha256: not a "sha256  path" line: ${line}`);
    return { sha256: m[1]!, file: m[2]! };
  });

describe("readiness.sha256", () => {
  it("lists the page and the six prototype scripts, seven files, and nothing else", () => {
    expect(recorded.map((r) => r.file)).toEqual([
      "public/readiness.html",
      "prototype-tests/pdf_fit.js",
      "prototype-tests/pdf_dynamic.js",
      "prototype-tests/saved_test.js",
      "prototype-tests/state_test.js",
      "prototype-tests/phone_print_test.js",
      "prototype-tests/email_test.js",
    ]);
    expect(recorded.length).toBe(7);
  });

  it.each(recorded)("$file has its recorded sha256", ({ file, sha256 }) => {
    const actual = createHash("sha256")
      .update(readFileSync(path.join(REPO_ROOT, file)))
      .digest("hex");
    expect(actual).toBe(sha256);
  });
});
