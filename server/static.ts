// The site's pages from the API's own origin (one service, no CORS). Active outside a local environment, and
// locally when the send route is on (server/config.ts). The API routes are matched before this.
// The page a visitor gets is the readiness page (public/readiness.html, copied by the
// build to the web directory), served as the file's exact bytes: nothing is inserted into it.
//   - GET or HEAD on /, on any path with no file extension and on /readiness.html answers with the readiness page,
//     never cached (no-cache), so a replaced file shows at once;
//   - any other file under the web directory is served, cached for an hour;
//   - a missing path with a file extension is a 404.
// Response headers (server/response_headers.ts): every response whose body is the page carries the
// page's Content-Security-Policy, made once from the page's own bytes when it is read here (its inline script is
// allowed by a hash computed from those bytes; none is typed). A page whose policy cannot be made with certainty
// refuses the start, by name (PagePolicyError). Every other answer written here keeps the short policy the server
// sets on every response (server/index.ts).
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pagePolicy } from "./response_headers.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
};

export const CACHE_NONE = "no-cache";
export const CACHE_SHORT = "public, max-age=3600";

/** The readiness page's file name in the web directory (public/readiness.html in the repository). */
export const PAGE_FILE = "readiness.html";

export class WebBuildMissingError extends Error {
  readonly code = "WEB_BUILD_MISSING";
  constructor(dir: string) {
    super(`the built front end is missing: ${path.join(dir, PAGE_FILE)} (run npm run build)`);
    this.name = "WebBuildMissingError";
  }
}

export interface StaticServer {
  /** Answers a GET or HEAD for the site; returns false for any other method (the caller's 404 applies). */
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): boolean;
  /** The Content-Security-Policy sent with the page, made from the page's bytes when the page was read. */
  readonly pagePolicy: string;
  /** The inline scripts that policy allows, each by its hash. */
  readonly pageInlineScripts: number;
}

export function createStaticServer(dir: string): StaticServer {
  const root = path.resolve(dir);
  const pageFile = path.join(root, PAGE_FILE);
  if (!existsSync(pageFile)) throw new WebBuildMissingError(root);
  const page = readFileSync(pageFile);
  // Made once, from the bytes that are served. Throws PagePolicyError: the server then does not start.
  const made = pagePolicy(page);

  const send = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: Buffer,
    type: string,
    cache: string,
    /** The page's own policy, for the page alone; left out, the response keeps the policy already set on it. */
    policy?: string,
  ) => {
    res.writeHead(status, {
      "content-type": type,
      "content-length": body.length,
      "cache-control": cache,
      "x-content-type-options": "nosniff",
      ...(policy === undefined ? {} : { "content-security-policy": policy }),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };

  return {
    pagePolicy: made.policy,
    pageInlineScripts: made.inlineScripts,
    handle(req, res, pathname) {
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        send(req, res, 400, Buffer.from("bad path"), TYPES[".txt"]!, CACHE_NONE);
        return true;
      }
      const file = path.resolve(root, "." + path.posix.normalize("/" + decoded));
      const inside = file === root || file.startsWith(root + path.sep);
      const isPage = file === pageFile;
      if (inside && !isPage && existsSync(file) && statSync(file).isFile()) {
        const ext = path.extname(file).toLowerCase();
        send(req, res, 200, readFileSync(file), TYPES[ext] ?? "application/octet-stream", CACHE_SHORT);
        return true;
      }
      if (path.posix.extname(decoded) && !(inside && isPage)) {
        send(req, res, 404, Buffer.from("not found"), TYPES[".txt"]!, CACHE_NONE);
        return true;
      }
      send(req, res, 200, page, TYPES[".html"]!, CACHE_NONE, made.policy);
      return true;
    },
  };
}
