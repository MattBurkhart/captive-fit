// What the page says about the emailed PDF, and what the server does, are the same. The page is only read
// here, as fixed strings, never changed. If a replaced page names another sender, another route, other typefaces or
// other marks, this fails and the server's settings are corrected with it. No browser.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../server/repo_root.ts";
import {
  addressOfSender,
  DEFAULT_MAIL_BCC,
  DEFAULT_MAIL_FROM,
  DEFAULT_MAIL_REPLY_TO,
} from "../server/config.ts";
import { FONT_HOSTS, PAGE_TYPEFACES, REQUIRED_GLYPHS } from "../server/pdf_maker.ts";
import { SEND_PDF_PATH } from "../server/send_pdf.ts";
import { REPORT_FILENAME, REPORT_SUBJECT, REPORT_TEXT } from "../server/mail_text.ts";

const page = readFileSync(path.join(REPO_ROOT, "public", "readiness.html"), "utf8");

function occurrences(text: string, fixed: string): number {
  let n = 0;
  for (let at = text.indexOf(fixed); at !== -1; at = text.indexOf(fixed, at + 1)) n++;
  return n;
}

describe("the page and the server agree about the emailed PDF", () => {
  it("the sender, the reply address and the route the page names are the server's defaults", () => {
    const line = `var MAIL={from:"${addressOfSender(DEFAULT_MAIL_FROM)}",reply:"${DEFAULT_MAIL_REPLY_TO}",route:"${SEND_PDF_PATH}"};`;
    expect(occurrences(page, line), line).toBe(1);
    expect(DEFAULT_MAIL_FROM).toBe("Captive Fit <reports@captivefit.realtech.one>");
    expect(addressOfSender(DEFAULT_MAIL_FROM)).toBe("reports@captivefit.realtech.one");
    // The copy of every PDF goes where a reply goes.
    expect(DEFAULT_MAIL_BCC).toBe(DEFAULT_MAIL_REPLY_TO);
    expect(DEFAULT_MAIL_BCC).toBe("captivefit@realtech.one");
  });

  it("the page loads exactly the two typefaces the server requires, from the hosts the browser may reach", () => {
    const families = PAGE_TYPEFACES.map((name) => `family=${name.replaceAll(" ", "+")}:`);
    for (const family of families) expect(occurrences(page, family), family).toBe(1);
    expect(occurrences(page, "family=")).toBe(PAGE_TYPEFACES.length);
    expect(occurrences(page, "https://fonts.googleapis.com/css2?")).toBe(1);
    expect([...FONT_HOSTS].sort()).toEqual(["fonts.googleapis.com", "fonts.gstatic.com"]);
  });

  it("the page draws its marks with the two characters the server checks for a glyph", () => {
    expect(REQUIRED_GLYPHS).toEqual([0x2713, 0x2715]);
    for (const cp of REQUIRED_GLYPHS)
      expect(page.includes(String.fromCodePoint(cp)), `U+${cp.toString(16)}`).toBe(true);
  });
});

describe("the emailed PDF's fixed text", () => {
  it("is exactly this, and holds nothing that could come from a request", () => {
    expect(REPORT_SUBJECT).toBe("Your Captive Fit readiness PDF");
    expect(REPORT_FILENAME).toBe("Captive-Readiness.pdf");
    expect(REPORT_TEXT).toBe(
      "Your captive readiness PDF is attached.\n\n" +
        "It was sent because this address was entered on the Captive Fit readiness page. If that was not you, you can ignore this message.\n\n" +
        "The figures are illustrative: an estimate from the answers entered, not advice.\n\n" +
        "Questions: reply to this message.\n\n" +
        "Captive Fit, by Realtech",
    );
  });
});
