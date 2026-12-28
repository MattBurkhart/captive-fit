// The emailed PDF's subject, body and attachment name. Fixed text, written here; nothing in it comes from a
// request. Plain text: the message carries no HTML.

export const REPORT_SUBJECT = "Your Captive Fit readiness PDF";

export const REPORT_TEXT = [
  "Your captive readiness PDF is attached.",
  "It was sent because this address was entered on the Captive Fit readiness page. If that was not you, you can ignore this message.",
  "The figures are illustrative: an estimate from the answers entered, not advice.",
  "Questions: reply to this message.",
  "Captive Fit, by Realtech",
].join("\n\n");

export const REPORT_FILENAME = "Captive-Readiness.pdf";
