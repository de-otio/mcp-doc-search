import { describe, expect, it } from "vitest";
import { MAX_MB, readZipEntries, verifyEntries } from "../../scripts/verify-vsix.mjs";

const GOOD = [
  "extension/package.json",
  "extension/dist/extension.js",
  "extension/dist/mcp-server.js",
  "extension/dist/embed-worker.js",
  "extension/node_modules/@huggingface/transformers/dist/transformers.node.cjs",
  "extension/node_modules/@lancedb/lancedb/dist/index.js",
  "extension/node_modules/",
];

describe("verifyEntries", () => {
  it("passes a clean archive", () => {
    expect(verifyEntries(GOOD, 40)).toEqual([]);
  });

  it("reports a missing required bundle", () => {
    const entries = GOOD.filter((e) => e !== "extension/dist/mcp-server.js");
    expect(verifyEntries(entries, 40)).toEqual(["MISSING: extension/dist/mcp-server.js"]);
  });

  it("reports a missing embedding worker bundle", () => {
    const entries = GOOD.filter((e) => e !== "extension/dist/embed-worker.js");
    expect(verifyEntries(entries, 40)).toEqual(["MISSING: extension/dist/embed-worker.js"]);
  });

  it("reports leaked dev paths by prefix", () => {
    const failures = verifyEntries([...GOOD, "extension/src/core/indexer.ts"], 40);
    expect(failures).toEqual(["LEAKED:  extension/src/"]);
  });

  it("rejects the size cap", () => {
    expect(verifyEntries(GOOD, MAX_MB + 0.1)).toEqual([`OVERSIZED: 80.1 MB > ${MAX_MB} MB cap`]);
  });

  it.each([
    "extension/.env",
    "extension/.env.local",
    "extension/certs/server.pem",
    "extension/certs/server.key",
    "extension/.npmrc",
    "extension/node_modules/some-lib/.npmrc",
    "extension/id_rsa",
    "extension/node_modules/some-lib/id_ed25519",
    "extension/github-token.txt",
    "extension/node_modules/some-lib/token.json",
    "extension/secrets.yaml",
    "extension/node_modules/deep/er/client_secret.json",
    "extension/.ENV",
    "extension/Token.txt",
  ])("rejects credential-shaped file %s at any depth", (path) => {
    const failures = verifyEntries([...GOOD, path], 40);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^SECRET: {2}/);
    expect(failures[0]).toContain(path);
  });

  it.each([
    "extension/node_modules/@huggingface/transformers/dist/tokenizers.js",
    "extension/node_modules/protobufjs/dist/tokenize.js",
    "extension/node_modules/some-lib/lib/secretbox.cjs",
    "extension/node_modules/some-lib/lib/id_generator.mjs",
    "extension/node_modules/some-lib/lib/tokens.js.map",
  ])("does not flag library source named like a credential: %s", (path) => {
    expect(verifyEntries([...GOOD, path], 40)).toEqual([]);
  });

  it("does not exempt file-type patterns on code-looking names", () => {
    // A key is a key, whatever else the name contains.
    expect(verifyEntries([...GOOD, "extension/lib/signing.js.key"], 40)).toHaveLength(1);
  });

  it("ignores directory entries", () => {
    expect(verifyEntries([...GOOD, "extension/node_modules/token-lib/"], 40)).toEqual([]);
  });

  it("does not stop at the first failure", () => {
    const entries = [
      "extension/dist/extension.js",
      "extension/src/x.ts",
      "extension/.env",
      "extension/node_modules/onnxruntime-web/dist/ort.js",
    ];
    const failures = verifyEntries(entries, 90);
    expect(failures).toEqual([
      "MISSING: extension/dist/mcp-server.js",
      "MISSING: extension/dist/embed-worker.js",
      "LEAKED:  extension/src/",
      "LEAKED:  extension/node_modules/onnxruntime-web/",
      "SECRET:  extension/.env (matches .env*)",
      "OVERSIZED: 90.0 MB > 80 MB cap",
    ]);
  });
});

/** A ZIP central directory plus end record: all that readZipEntries looks at. */
function zipOf(names: string[], { extra = 0, comment = "" } = {}): Buffer {
  const entries = names.map((name) => {
    const nameBytes = Buffer.from(name, "utf8");
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt16LE(extra, 30);
    return Buffer.concat([header, nameBytes, Buffer.alloc(extra)]);
  });
  const directory = Buffer.concat(entries);
  const localPart = Buffer.from("file data");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(localPart.length, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([localPart, directory, end, Buffer.from(comment)]);
}

describe("readZipEntries", () => {
  const names = ["extension/dist/", "extension/media/with space.png", "extension/ä.md"];

  it("lists every entry, keeping spaces and non-ASCII names", () => {
    expect(readZipEntries(zipOf(names))).toEqual(names);
  });

  it("skips extra fields and an archive comment", () => {
    expect(readZipEntries(zipOf(names, { extra: 9, comment: "built by CI" }))).toEqual(names);
  });

  it("returns an empty list for an empty archive, which verifyEntries then fails", () => {
    expect(readZipEntries(zipOf([]))).toEqual([]);
    expect(verifyEntries([], 1)).not.toEqual([]);
  });

  it("throws on input that is not a ZIP", () => {
    expect(() => readZipEntries(Buffer.from("garbage\n"))).toThrow("not a ZIP archive");
    expect(() => readZipEntries(Buffer.alloc(0))).toThrow("not a ZIP archive");
  });

  it("throws on a truncated archive", () => {
    const zip = zipOf(names);
    expect(() => readZipEntries(zip.subarray(0, zip.length - 1))).toThrow("not a ZIP archive");
  });

  it("throws when the entry count does not match the directory", () => {
    const zip = zipOf(names);
    zip.writeUInt16LE(names.length - 1, zip.length - 12);
    expect(() => readZipEntries(zip)).toThrow("lists 2 entries, found 3");
  });

  it("throws on a damaged entry header", () => {
    const zip = zipOf(names);
    zip.writeUInt8(0, "file data".length);
    expect(() => readZipEntries(zip)).toThrow("damaged at entry 0");
  });

  it("throws on ZIP64", () => {
    const zip = zipOf(names);
    zip.writeUInt16LE(0xffff, zip.length - 12);
    expect(() => readZipEntries(zip)).toThrow("ZIP64");
  });
});
