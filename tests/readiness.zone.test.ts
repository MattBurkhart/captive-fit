// The page and the server agree about the time zone's name.
// The page names its browser's zone, sends the name as `zone` only when it has the shape below, and prints the
// date of the browser that draws it; the server checks the same shape and gives the name to its PDF browser so the
// emailed PDF carries the visitor's date. The page is only read here, as fixed strings, never changed. If a replaced
// page names its zone by another pattern, sends it under another field or dates its sheets another way, this fails
// and the server is corrected with it. No browser.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../server/repo_root.ts";
import {
  BODY_FIELDS,
  OPTIONAL_BODY_FIELDS,
  ZONE_PATTERN,
  ZONE_PATTERN_SOURCE,
} from "../server/send_validate.ts";

const page = readFileSync(path.join(REPO_ROOT, "public", "readiness.html"), "utf8");

function occurrences(text: string, fixed: string): number {
  let n = 0;
  for (let at = text.indexOf(fixed); at !== -1; at = text.indexOf(fixed, at + 1)) n++;
  return n;
}

describe("the page and the server agree about the visitor's time zone", () => {
  it("the page names its zone by one pattern, and the server's pattern is that text, character for character", () => {
    const line =
      "function zoneName(){try{var z=Intl.DateTimeFormat().resolvedOptions().timeZone;" +
      `return typeof z==="string"&&/${ZONE_PATTERN_SOURCE}/.test(z)?z:"";}catch(e){return "";}}`;
    expect(occurrences(page, line), line).toBe(1);
    expect(occurrences(page, "function zoneName(")).toBe(1);
    // The same pattern, as the server uses it.
    for (const name of ["America/Chicago", "Etc/GMT+5", "America/Port-au-Prince", "x", "z".repeat(64)])
      expect(ZONE_PATTERN.test(name), name).toBe(true);
    for (const name of ["", "z".repeat(65), "America Chicago", "America/Chicago\n", "Europe/Zürich", "a.b"])
      expect(ZONE_PATTERN.test(name), JSON.stringify(name)).toBe(false);
  });

  it("the page adds the name to its request in one place, as `zone`, and only when it has one", () => {
    expect(occurrences(page, "if(zone)msg.zone=zone;")).toBe(1);
    expect(occurrences(page, "msg.zone")).toBe(1);
    // The field the page may add is the one field the server takes beside its three.
    expect([...BODY_FIELDS, ...OPTIONAL_BODY_FIELDS]).toEqual(["to", "scenario", "contact", "zone"]);
  });

  it("the page prints the date of the browser that draws it, in that browser's own time zone", () => {
    // No zone is named in the call: the date is the browser's. So the server sets its PDF browser's zone, and
    // hands the page nothing.
    const line =
      'var today=new Date().toLocaleDateString("en-US",{year:"numeric",month:"long",day:"numeric"});';
    expect(occurrences(page, line), line).toBe(1);
    expect(occurrences(page, "toLocaleDateString(")).toBe(1);
  });
});
