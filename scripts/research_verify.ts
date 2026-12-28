// research:verify: the files
// the page's state tables are built from, review/research/state/, against the sha256 each has in that folder's
// MANIFEST.sha256 (shasum -c form). A file whose sha256 differs, a listed file that is missing, a line that is not a
// "sha256  name" line, and a file in the folder the manifest does not list are each refused by name; the exit code is
// then 1. The page's own bytes and its six prototype scripts stay checked by tests/readiness.sha256.test.ts.
//   node scripts/research_verify.ts            (npm run research:verify)
//   node scripts/research_verify.ts <folder>   (another folder holding a MANIFEST.sha256)
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const STATE_RESEARCH_DIR = path.join(ROOT, "review", "research", "state");
export const MANIFEST = "MANIFEST.sha256";

export interface VerifyResult {
  ok: string[];
  faults: string[];
}

export function verifyFolder(dir: string): VerifyResult {
  const ok: string[] = [];
  const faults: string[] = [];
  const manifestFile = path.join(dir, MANIFEST);
  if (!existsSync(manifestFile)) return { ok, faults: [`${path.relative(ROOT, manifestFile)} is missing`] };
  const listed = new Set<string>();
  const lines = readFileSync(manifestFile, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
  for (const line of lines) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m) {
      faults.push(`${MANIFEST}: not a "sha256  name" line: ${line.slice(0, 80)}`);
      continue;
    }
    const expected = m[1]!;
    const name = m[2]!;
    listed.add(name);
    const file = path.join(dir, name);
    if (!existsSync(file)) {
      faults.push(`${name}: listed in ${MANIFEST} and missing`);
      continue;
    }
    const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (actual === expected) ok.push(name);
    else faults.push(`${name}: sha256 ${actual} != ${MANIFEST} ${expected}`);
  }
  for (const name of readdirSync(dir).sort())
    if (name !== MANIFEST && !listed.has(name))
      faults.push(`${name}: in the folder and not listed in ${MANIFEST}`);
  return { ok, faults };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const dir = process.argv[2] ? path.resolve(process.argv[2]) : STATE_RESEARCH_DIR;
  const { ok, faults } = verifyFolder(dir);
  const where = path.relative(ROOT, dir) || dir;
  for (const name of ok) console.log(`research:verify: ${where}/${name}: OK`);
  for (const f of faults) console.error(`research:verify: ${where}/${f}`);
  if (faults.length || !ok.length) {
    console.error(`research:verify: FAILED (${faults.length} fault(s), ${ok.length} file(s) OK)`);
    process.exit(1);
  }
  console.log(`research:verify: all ${ok.length} files match ${where}/${MANIFEST}`);
}
