// Response headers.
//
// Every response the server's own code writes carries three headers, each exactly once:
//   - Referrer-Policy: no-referrer;
//   - X-Content-Type-Options: nosniff;
//   - one Content-Security-Policy. A response whose body is the readiness page carries the page's policy
//     (pagePolicy, below). Every other response carries OTHER_POLICY: nothing may be loaded by it, and nothing may
//     frame it.
// The server's one request listener sets all three before anything else runs (setBaseHeaders, called in
// server/index.ts), so a route cannot forget them; server/static.ts then replaces the policy on the page.
//
// The page's policy allows the page's inline script by its hash, and the hash is computed here from the bytes
// that are served, once, when the page is read. No hash is typed anywhere: a replaced page needs no change here.
// Scripts are never allowed by 'unsafe-inline', 'unsafe-eval' or a host. 'unsafe-inline' is there for styles only:
// the page holds style="…" attributes, in its markup and in markup its script writes, and an attribute cannot be
// allowed by a hash.
//
// Finding the script (inlineScripts). A browser hashes the script's text as its HTML parser read it. So the page
// is read here the way that parser's tokenizer reads it, for the forms this reader models, and anything else is
// refused by name (PagePolicyError): the server then does not start, and the host keeps the deployment before.
// A page that is served with a policy whose hash is not the browser's would be a dead page.
//   Modelled: `<!doctype html>`; comments; start and end tags with their attributes; the elements whose contents
//   are text, not markup (script, style, title, textarea); and, inside <svg>, a short list of plain SVG elements
//   and a <desc> holding text only.
//   Refused: a page that is not UTF-8, or holds a carriage return or a NUL (the parser would change them, and the
//   text hashed would no longer be the file's bytes); any other `<!…>` or `<?…>` form; a comment closed in one of
//   the parser's unusual ways; an element whose contents the parser reads by rules of its own that are not
//   modelled here (NOT_MODELLED, and inside <svg> everything outside SVG_MODELLED); a script with a `src` (it
//   cannot be allowed by a hash); a script whose text holds `<!--` (the parser may then end it elsewhere); a
//   script, style, title, textarea, tag, comment or <svg> that never ends.
// The tests compare this reader with a real HTML parser (jsdom, a development dependency) on the page and on
// stand-in pages, and the built-site tests show a real browser running the page under the policy.
//
// What these headers are not on: Node's own bare
// answers to a request it cannot parse (400, 408, 417, 431), written before any of this code runs, and whatever
// the host's edge answers by itself.
//
// Erasable TypeScript only.
import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";

export const REFERRER_POLICY = "no-referrer";
export const CONTENT_TYPE_OPTIONS = "nosniff";

/** The policy of every response whose body is not the readiness page. */
export const OTHER_POLICY = "default-src 'none'; frame-ancestors 'none'";

/**
 * Sets the three headers on a response before anything is written. A later writeHead that names one of them
 * replaces it (server/static.ts does, with the page's policy): there is never a second header of the same name.
 */
export function setBaseHeaders(res: ServerResponse): void {
  res.setHeader("referrer-policy", REFERRER_POLICY);
  res.setHeader("x-content-type-options", CONTENT_TYPE_OPTIONS);
  res.setHeader("content-security-policy", OTHER_POLICY);
}

export type PagePolicyRefusal =
  | "PAGE_NOT_UTF8"
  | "PAGE_CONTROL_CHARACTER"
  | "PAGE_MARKUP_NOT_MODELLED"
  | "PAGE_ELEMENT_NOT_MODELLED"
  | "PAGE_SCRIPT_EXTERNAL"
  | "PAGE_SCRIPT_NOT_HASHABLE";

/** The page's policy could not be made with certainty: the server refuses to start, by name. */
export class PagePolicyError extends Error {
  readonly code: PagePolicyRefusal;
  constructor(code: PagePolicyRefusal, what: string) {
    super(`the page's Content-Security-Policy cannot be made: ${what}`);
    this.name = "PagePolicyError";
    this.code = code;
  }
}

/** Elements whose contents the HTML parser reads by rules of its own, which this reader does not model. */
export const NOT_MODELLED: ReadonlySet<string> = new Set([
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
  "template",
  "math",
  "frameset",
]);

/** Elements whose contents are text up to their own end tag, never markup. */
const TEXT_ELEMENTS: ReadonlySet<string> = new Set(["style", "title", "textarea"]);

/**
 * The elements modelled inside <svg>: plain SVG elements, whose contents the parser reads as ordinary tags and
 * text. Anything else inside <svg> is refused: a script or a style there is not text as it is in HTML, some
 * elements (foreignObject, title) switch the parser back to HTML, and an HTML element closes the <svg> early.
 * <desc> is one of the switching elements and is modelled only with text inside it.
 */
export const SVG_MODELLED: ReadonlySet<string> = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "clippath",
  "mask",
  "lineargradient",
  "radialgradient",
  "stop",
  "text",
  "tspan",
  "desc",
]);

/** The parser's white space inside a tag (a carriage return is refused before any tag is read). */
const isSpace = (c: string | undefined): boolean => c === "\t" || c === "\n" || c === "\f" || c === " ";
const isLetter = (c: string | undefined): boolean => c !== undefined && /^[A-Za-z]$/.test(c);
/** Lower case as the parser makes it: the 26 ASCII letters only. */
const asciiLower = (s: string): string =>
  s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

interface Tag {
  name: string;
  /** The attributes' names, lower case. */
  attributes: Set<string>;
  selfClosing: boolean;
  /** The index just past the tag's `>`. */
  end: number;
}

type Refuse = (code: PagePolicyRefusal, what: string, at: number) => never;

/** Reads one tag from the first character of its name, as the tokenizer does: names, `=`, the three kinds of value. */
function readTag(html: string, nameAt: number, refuse: Refuse): Tag {
  const n = html.length;
  let i = nameAt;
  while (i < n && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">") i++;
  const name = asciiLower(html.slice(nameAt, i));
  const attributes = new Set<string>();
  const unfinished = (): never =>
    refuse("PAGE_MARKUP_NOT_MODELLED", `a <${name}> tag that never ends`, nameAt);
  for (;;) {
    while (i < n && isSpace(html[i])) i++;
    if (i >= n) return unfinished();
    if (html[i] === ">") return { name, attributes, selfClosing: false, end: i + 1 };
    if (html[i] === "/") {
      if (html[i + 1] === ">") return { name, attributes, selfClosing: true, end: i + 2 };
      i++;
      continue;
    }
    // An attribute's name: its first character whatever it is (the tokenizer takes a leading "=" into the name).
    const attributeAt = i;
    i++;
    while (i < n && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i++;
    attributes.add(asciiLower(html.slice(attributeAt, i)));
    while (i < n && isSpace(html[i])) i++;
    if (html[i] !== "=") continue;
    i++;
    while (i < n && isSpace(html[i])) i++;
    if (i >= n) return unfinished();
    const quote = html[i];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, i + 1);
      if (close < 0) return unfinished();
      i = close + 1;
    } else if (quote !== ">") {
      // An unquoted value runs to white space or ">", and takes a "/" into itself.
      while (i < n && !isSpace(html[i]) && html[i] !== ">") i++;
    }
  }
}

/** Where the text of a script, style, title or textarea ends: its end tag's `<`, or -1 when it never ends. */
function endOfText(html: string, from: number, name: string): number {
  for (let i = html.indexOf("</", from); i >= 0; i = html.indexOf("</", i + 2)) {
    const after = html[i + 2 + name.length];
    if (
      asciiLower(html.slice(i + 2, i + 2 + name.length)) === name &&
      (isSpace(after) || after === "/" || after === ">")
    )
      return i;
  }
  return -1;
}

/**
 * The text of each inline script in the page (each <script> with no `src`), in the page's order, exactly as a
 * browser's parser reads it. Throws PagePolicyError for a page this reader cannot read with certainty.
 */
export function inlineScripts(page: Buffer): string[] {
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(page);
  } catch {
    throw new PagePolicyError("PAGE_NOT_UTF8", "the page is not valid UTF-8");
  }
  const lineOf = (at: number): number => html.slice(0, at).split("\n").length;
  const refuse: Refuse = (code, what, at) => {
    throw new PagePolicyError(code, `${what} (line ${lineOf(at)})`);
  };
  const control = /[\r\0]/.exec(html);
  if (control)
    refuse(
      "PAGE_CONTROL_CHARACTER",
      `the page holds a ${control[0] === "\r" ? "carriage return" : "NUL character"}, which a browser's parser changes`,
      control.index,
    );

  const scripts: string[] = [];
  let svgDepth = 0;
  let svgAt = 0;
  let inDesc = false;
  let i = 0;
  for (;;) {
    i = html.indexOf("<", i);
    if (i < 0) break;
    const next = html[i + 1];

    if (html.startsWith("<!--", i)) {
      const body = i + 4;
      if (html[body] === ">" || html.startsWith("->", body))
        refuse("PAGE_MARKUP_NOT_MODELLED", "a comment closed at once (<!--> or <!--->)", i);
      const close = html.indexOf("-->", body);
      if (close < 0) refuse("PAGE_MARKUP_NOT_MODELLED", "a comment that never ends", i);
      const bang = html.indexOf("--!>", body);
      if (bang >= 0 && bang < close)
        refuse("PAGE_MARKUP_NOT_MODELLED", "a comment closed with --!>, which this reader does not model", i);
      i = close + 3;
      continue;
    }

    if (next === "!") {
      const doctype = /^<![Dd][Oo][Cc][Tt][Yy][Pp][Ee][\t\n\f ]+[Hh][Tt][Mm][Ll][\t\n\f ]*>/.exec(
        html.slice(i, i + 64),
      );
      if (!doctype)
        refuse("PAGE_MARKUP_NOT_MODELLED", "a <!…> form that is neither <!doctype html> nor a comment", i);
      i += doctype![0].length;
      continue;
    }

    if (next === "?") refuse("PAGE_MARKUP_NOT_MODELLED", "a <?…> form", i);

    if (next === "/") {
      if (!isLetter(html[i + 2]))
        refuse("PAGE_MARKUP_NOT_MODELLED", "a </ that does not begin an end tag", i);
      const tag = readTag(html, i + 2, refuse);
      if (svgDepth > 0) {
        if (tag.name === "svg") svgDepth--;
        if (tag.name === "desc") inDesc = false;
      }
      i = tag.end;
      continue;
    }

    if (!isLetter(next)) {
      // A "<" that begins nothing is text.
      i++;
      continue;
    }

    const tag = readTag(html, i + 1, refuse);
    if (svgDepth > 0) {
      if (inDesc) refuse("PAGE_ELEMENT_NOT_MODELLED", `a <${tag.name}> element inside an SVG <desc>`, i);
      if (!SVG_MODELLED.has(tag.name))
        refuse("PAGE_ELEMENT_NOT_MODELLED", `a <${tag.name}> element inside <svg>`, i);
      if (!tag.selfClosing) {
        if (tag.name === "svg") svgDepth++;
        if (tag.name === "desc") inDesc = true;
      }
      i = tag.end;
      continue;
    }
    if (NOT_MODELLED.has(tag.name))
      refuse(
        "PAGE_ELEMENT_NOT_MODELLED",
        `a <${tag.name}> element, whose contents this reader does not model`,
        i,
      );
    if (tag.name === "svg") {
      if (!tag.selfClosing) {
        svgDepth = 1;
        svgAt = i;
      }
      i = tag.end;
      continue;
    }
    if (tag.name === "script") {
      if (tag.attributes.has("src"))
        refuse("PAGE_SCRIPT_EXTERNAL", "a script with a src, which cannot be allowed by a hash", i);
      const end = endOfText(html, tag.end, "script");
      if (end < 0) refuse("PAGE_SCRIPT_NOT_HASHABLE", "a script that never ends", i);
      const text = html.slice(tag.end, end);
      if (text.includes("<!--"))
        refuse(
          "PAGE_SCRIPT_NOT_HASHABLE",
          "a script whose text holds <!--, after which a browser may end the script elsewhere",
          i,
        );
      scripts.push(text);
      // The end tag itself is read as a tag on the next turn.
      i = end;
      continue;
    }
    if (TEXT_ELEMENTS.has(tag.name)) {
      const end = endOfText(html, tag.end, tag.name);
      if (end < 0) refuse("PAGE_MARKUP_NOT_MODELLED", `a <${tag.name}> that never ends`, i);
      i = end;
      continue;
    }
    i = tag.end;
  }
  if (svgDepth > 0) refuse("PAGE_MARKUP_NOT_MODELLED", "an <svg> that never ends", svgAt);
  return scripts;
}

/** The source expression that allows one inline script: `sha256-` and the base64 of its text's UTF-8 bytes. */
export const scriptHash = (text: string): string =>
  `sha256-${createHash("sha256").update(text, "utf8").digest("base64")}`;

export interface PagePolicy {
  /** The Content-Security-Policy header's value for a response whose body is this page. */
  policy: string;
  /** The inline scripts found in the page. */
  inlineScripts: number;
}

/**
 * The page's policy, made from the page's own bytes. Each inline script is allowed by its hash, in the page's
 * order; a page with no inline script allows no script at all. Throws PagePolicyError (inlineScripts).
 */
export function pagePolicy(page: Buffer): PagePolicy {
  const scripts = inlineScripts(page);
  const hashes = [...new Set(scripts.map(scriptHash))];
  const policy = [
    "default-src 'none'",
    `script-src ${hashes.length ? hashes.map((h) => `'${h}'`).join(" ") : "'none'"}`,
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return { policy, inlineScripts: scripts.length };
}
