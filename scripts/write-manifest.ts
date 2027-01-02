import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const DEFAULT_ROOT_DIR = resolve(import.meta.dir, "..");
const LOWER_SHA256_RE = /^[0-9a-f]{64}$/;

export interface ExtensionManifest {
  v: 2;
  release_ts: number;
  extensions: {
    chat: {
      any: string;
    };
  };
}

export interface WriteManifestOptions {
  bundlePath?: string;
  outPath?: string;
  releaseTs?: number;
}

export function sha256File(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

export function buildManifest(bundlePath: string, releaseTs?: number): ExtensionManifest {
  const absBundle = resolve(bundlePath);
  if (!existsSync(absBundle)) {
    throw new Error(`Bundle file not found: ${absBundle}`);
  }
  const ts = releaseTs ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(ts) || ts <= 0) {
    throw new Error(`Invalid release_ts: ${ts}`);
  }
  return {
    v: 2,
    release_ts: ts,
    extensions: {
      chat: {
        any: sha256File(absBundle),
      },
    },
  };
}

export function writeManifest(options: WriteManifestOptions = {}): ExtensionManifest {
  const bundlePath = resolve(options.bundlePath ?? join(DEFAULT_ROOT_DIR, "dist", "tunn-chat"));
  const outPath = resolve(options.outPath ?? join(dirname(bundlePath), "manifest.json"));
  const manifest = buildManifest(bundlePath, options.releaseTs);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

export function verifyManifest(manifestPath: string, bundlePath: string): ExtensionManifest {
  const absManifest = resolve(manifestPath);
  const absBundle = resolve(bundlePath);
  if (!existsSync(absManifest)) {
    throw new Error(`Manifest file not found: ${absManifest}`);
  }
  if (!existsSync(absBundle)) {
    throw new Error(`Bundle file not found: ${absBundle}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(absManifest, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to parse manifest JSON ${absManifest}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Manifest must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;

  if (obj["v"] !== 2) {
    throw new Error(`Manifest v must be 2, got ${JSON.stringify(obj["v"])}`);
  }
  if (typeof obj["release_ts"] !== "number" || !Number.isInteger(obj["release_ts"]) || obj["release_ts"] <= 0) {
    throw new Error(`Manifest release_ts must be a positive integer, got ${JSON.stringify(obj["release_ts"])}`);
  }
  if ("clients" in obj) {
    throw new Error("Extension-only manifest must not include clients");
  }
  if ("sig" in obj) {
    throw new Error("Unsigned manifest must not include sig");
  }

  const extensions = obj["extensions"];
  if (!extensions || typeof extensions !== "object" || Array.isArray(extensions)) {
    throw new Error("Manifest extensions must be an object");
  }
  const chat = (extensions as Record<string, unknown>)["chat"];
  if (!chat || typeof chat !== "object" || Array.isArray(chat)) {
    throw new Error("Manifest extensions.chat must be an object");
  }
  const anyHash = (chat as Record<string, unknown>)["any"];
  if (typeof anyHash !== "string" || !LOWER_SHA256_RE.test(anyHash)) {
    throw new Error(`Manifest extensions.chat.any must be a lowercase 64-hex SHA-256, got ${JSON.stringify(anyHash)}`);
  }

  const actualHash = sha256File(absBundle);
  if (anyHash !== actualHash) {
    throw new Error(`Manifest SHA-256 mismatch: manifest has ${anyHash}, bundle ${absBundle} has ${actualHash}`);
  }

  return obj as unknown as ExtensionManifest;
}

function parseCliArgs(argv: readonly string[]): {
  bundlePath: string;
  outPath: string;
  releaseTs?: number;
  verifyPath?: string;
} {
  let bundlePath = join(DEFAULT_ROOT_DIR, "dist", "tunn-chat");
  let outPath = join(DEFAULT_ROOT_DIR, "dist", "manifest.json");
  let releaseTs: number | undefined;
  let verifyPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--bundle") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --bundle");
      bundlePath = next;
    } else if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --out");
      outPath = next;
    } else if (arg === "--release-ts") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --release-ts");
      releaseTs = Number(next);
    } else if (arg === "--verify") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --verify");
      verifyPath = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { bundlePath, outPath, releaseTs, verifyPath };
}

if (import.meta.main) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.verifyPath) {
      const verified = verifyManifest(args.verifyPath, args.bundlePath);
      console.log(
        `Verified manifest ${resolve(args.verifyPath)} (v=${verified.v}, release_ts=${verified.release_ts}, sha256=${verified.extensions.chat.any})`,
      );
    } else {
      const manifest = writeManifest({
        bundlePath: args.bundlePath,
        outPath: args.outPath,
        releaseTs: args.releaseTs,
      });
      console.log(
        `Wrote manifest -> ${resolve(args.outPath)} (release_ts=${manifest.release_ts}, sha256=${manifest.extensions.chat.any})`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
