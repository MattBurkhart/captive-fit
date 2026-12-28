// The site's build: dist/web is emptied, then the readiness page and its two icons are copied into it from
// public/, byte for byte. Nothing else is written. The server serves dist/web
// (server/index.ts WEB_DIR; server/static.ts). A file missing from public/ fails the build, by name.
//   node scripts/build_web.ts        (the first step of npm run build; npm run dev runs it too)
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PUBLIC_DIR = path.join(ROOT, "public");
export const WEB_OUT = path.join(ROOT, "dist", "web");

/** Everything the site serves: the page, and the two icons a browser asks for by name. */
export const SITE_FILES = ["readiness.html", "favicon-32.png", "apple-touch-icon.png"] as const;

export function buildWeb(): string[] {
  for (const f of SITE_FILES)
    if (!existsSync(path.join(PUBLIC_DIR, f))) throw new Error(`build_web: public/${f} is missing`);
  rmSync(WEB_OUT, { recursive: true, force: true });
  mkdirSync(WEB_OUT, { recursive: true });
  for (const f of SITE_FILES) copyFileSync(path.join(PUBLIC_DIR, f), path.join(WEB_OUT, f));
  return SITE_FILES.map((f) => path.join("dist", "web", f));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    for (const f of buildWeb()) console.log(`build_web: ${f}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
