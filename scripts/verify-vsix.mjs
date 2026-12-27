#!/usr/bin/env node
/**
 * Smoke-checks a packaged VSIX before publish.
 *
 * Usage: node scripts/verify-vsix.mjs --target=<target>
 *
 * Locates the .vsix matching the given --target, reads its entry list, then
 * asserts:
 *   - dist/extension.js is present
 *   - dist/mcp-server.js is present
 *   - dist/embed-worker.js is present (the built-in model's child process)
 *   - no src/** files leaked in
 *   - no node_modules/onnxruntime-web/** files leaked in
 *   - no internal/dev files leaked in (CLAUDE.md, .vscode/, ...)
 *   - no credential-shaped files anywhere in the archive (.env*, *.pem,
 *     *.key, .npmrc, id_*, *token*, *secret*) — see FORBIDDEN_NAMES
 *   - VSIX size is under a sane upper bound
 *
 * The checks are pure functions over the entry list so they can be unit
 * tested (test/unit/verify-vsix.test.ts); the CLI wrapper at the bottom
 * only runs when this file is executed directly.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED = [
  "extension/dist/extension.js",
  "extension/dist/mcp-server.js",
  "extension/dist/embed-worker.js",
];

/** Path prefixes that must not appear in the archive. */
export const FORBIDDEN_PREFIXES = [
  "extension/src/",
  "extension/node_modules/onnxruntime-web/",
  "extension/test/",
  "extension/coverage/",
  "extension/plans/",
  // Internal/dev files that must never ship.
  "extension/CLAUDE.md",
  "extension/CONTRIBUTING.md",
  "extension/CODE_OF_CONDUCT.md",
  "extension/SECURITY.md",
  "extension/vitest.config.ts",
  "extension/eslint.config.mjs",
  "extension/analysis/",
  "extension/bin/",
  "extension/.doc-search-index/",
  "extension/.mcp.json",
  "extension/.vscode/",
  "extension/.claude/",
  "extension/package-lock.json",
];

/**
 * Credential-shaped file names, matched against the basename of EVERY
 * entry at any depth (a `.env` or private key three node_modules levels
 * down is just as much a leak as one at the root).
 *
 * `codeExempt` patterns are name heuristics (`*token*`, `*secret*`,
 * `id_*`) that legitimately occur as source-file names inside libraries
 * (`tokenizers.js`, `tokenize.js`, ...). For those, entries with a code
 * extension are exempt; a real credential dump is never a `.js` file.
 * File-type patterns (`.env*`, `*.pem`, `*.key`, `.npmrc`) have no exemption.
 */
export const FORBIDDEN_NAMES = [
  { label: ".env*", test: (n) => n === ".env" || n.startsWith(".env.") },
  { label: "*.pem", test: (n) => n.endsWith(".pem") },
  { label: "*.key", test: (n) => n.endsWith(".key") },
  { label: ".npmrc", test: (n) => n === ".npmrc" },
  { label: "id_*", test: (n) => n.startsWith("id_"), codeExempt: true },
  { label: "*token*", test: (n) => n.includes("token"), codeExempt: true },
  { label: "*secret*", test: (n) => n.includes("secret"), codeExempt: true },
];

const CODE_EXTENSIONS = [".js", ".cjs", ".mjs", ".ts", ".mts", ".cts", ".map", ".wasm", ".node"];

export const MAX_MB = 80;

const EOCD_SIGNATURE = 0x06054b50; // end of central directory
const EOCD_SIZE = 22;
const ENTRY_SIGNATURE = 0x02014b50; // central directory file header
const ENTRY_SIZE = 46;

/**
 * List the entry names of a ZIP archive from its central directory. Read here
 * rather than with `unzip`, which not every CI runner has. Throws on anything
 * unexpected, so that a file it cannot read in full never passes the checks.
 */
export function readZipEntries(zip) {
  // The end record is last, followed only by a comment whose length it states.
  let end = zip.length - EOCD_SIZE;
  while (
    end >= 0 &&
    !(
      zip.readUInt32LE(end) === EOCD_SIGNATURE &&
      end + EOCD_SIZE + zip.readUInt16LE(end + 20) === zip.length
    )
  ) {
    end--;
  }
  if (end < 0) throw new Error("not a ZIP archive: no end of central directory");

  const count = zip.readUInt16LE(end + 10);
  const size = zip.readUInt32LE(end + 12);
  let offset = zip.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported");
  }
  if (offset + size !== end) throw new Error("ZIP central directory has an unexpected size");

  const names = [];
  while (offset < end) {
    if (offset + ENTRY_SIZE > end || zip.readUInt32LE(offset) !== ENTRY_SIGNATURE) {
      throw new Error(`ZIP central directory is damaged at entry ${names.length}`);
    }
    const nameStart = offset + ENTRY_SIZE;
    const nameEnd = nameStart + zip.readUInt16LE(offset + 28);
    names.push(zip.toString("utf8", nameStart, nameEnd));
    offset = nameEnd + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  if (offset !== end || names.length !== count) {
    throw new Error(`ZIP central directory lists ${count} entries, found ${names.length}`);
  }
  return names;
}

function isCodeFile(name) {
  const lower = name.toLowerCase();
  return CODE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Run every check over an archive entry list. Returns the list of failure
 * messages (empty when the VSIX passes).
 */
export function verifyEntries(entries, sizeMB) {
  const failures = [];
  const set = new Set(entries);

  for (const r of REQUIRED) {
    if (!set.has(r)) failures.push(`MISSING: ${r}`);
  }
  for (const f of FORBIDDEN_PREFIXES) {
    if (entries.some((e) => e.startsWith(f))) failures.push(`LEAKED:  ${f}`);
  }
  for (const e of entries) {
    if (e.endsWith("/")) continue; // directory entry
    const name = basename(e).toLowerCase();
    for (const rule of FORBIDDEN_NAMES) {
      if (rule.codeExempt && isCodeFile(name)) continue;
      if (rule.test(name)) failures.push(`SECRET:  ${e} (matches ${rule.label})`);
    }
  }
  if (sizeMB > MAX_MB) {
    failures.push(`OVERSIZED: ${sizeMB.toFixed(1)} MB > ${MAX_MB} MB cap`);
  }
  return failures;
}

function main() {
  const args = Object.fromEntries(
    process.argv
      .slice(2)
      .filter((a) => a.startsWith("--"))
      .map((a) => {
        const [k, v] = a.replace(/^--/, "").split("=");
        return [k, v ?? true];
      }),
  );

  const target = args.target;
  if (!target) {
    console.error("Usage: node scripts/verify-vsix.mjs --target=<target>");
    process.exit(1);
  }

  const vsixes = readdirSync(".").filter((f) => f.endsWith(".vsix") && f.includes(target));
  if (vsixes.length === 0) {
    console.error(`No VSIX found for target ${target}`);
    process.exit(1);
  }
  if (vsixes.length > 1) {
    console.error(`Multiple VSIXes found for target ${target}: ${vsixes.join(", ")}`);
    process.exit(1);
  }

  const vsix = vsixes[0];
  const zip = readFileSync(vsix);
  const sizeMB = zip.length / 1024 / 1024;
  console.log(`Verifying ${vsix} (${sizeMB.toFixed(1)} MB)`);

  const entries = readZipEntries(zip);
  const failures = verifyEntries(entries, sizeMB);
  if (failures.length > 0) {
    console.error("VSIX verification failed:");
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }

  console.log(`OK: ${vsix} passed verification (${entries.length} entries)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
