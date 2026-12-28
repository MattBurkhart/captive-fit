// The page's state table is the filed research's. review/research/state/state_data.js is the
// output of build_state_data.py from the checked research rows (filed beside it); its second line is the
// premium tax table (STAX) and its third the state-fund table (WCFUND, with WCPEND). Each of those two lines appears in
// public/readiness.html exactly once, as a fixed string, the whole line with its indentation. The page is only read
// here, never changed. No browser.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../server/repo_root.ts";

const page = readFileSync(path.join(REPO_ROOT, "public", "readiness.html"), "utf8");
const lines = readFileSync(
  path.join(REPO_ROOT, "review", "research", "state", "state_data.js"),
  "utf8",
).split("\n");

/** How many times a fixed string occurs in a text (no pattern matching). */
function occurrences(text: string, fixed: string): number {
  let n = 0;
  for (let at = text.indexOf(fixed); at !== -1; at = text.indexOf(fixed, at + 1)) n++;
  return n;
}

describe("the page's state table is the filed research's (review/research/state/state_data.js)", () => {
  it("state_data.js is three lines: the comment, the STAX line and the WCFUND line", () => {
    expect(lines.length, "three lines and the closing newline").toBe(4);
    expect(lines[3]).toBe("");
    expect(lines[1]!.startsWith("  var STAX={")).toBe(true);
    expect(lines[1]!.endsWith("};")).toBe(true);
    expect(lines[2]!.startsWith("  var WCFUND={")).toBe(true);
    expect(lines[2]!.endsWith("};")).toBe(true);
  });

  it.each([
    { name: "line 2, the STAX line", index: 1 },
    { name: "line 3, the WCFUND line", index: 2 },
  ])("$name appears exactly once in public/readiness.html", ({ index }) => {
    expect(occurrences(page, lines[index]!)).toBe(1);
  });
});
