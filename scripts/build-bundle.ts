import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { type ExtensionManifest, writeManifest } from "./write-manifest.ts";

const DEFAULT_ROOT_DIR = resolve(import.meta.dir, "..");
export const SHEBANG = "#!/usr/bin/env bun\n";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

export interface EmbeddedAssetMap {
  [pathname: string]: { contentType: string; base64: string };
}

export interface BuildBundleOptions {
  rootDir?: string;
  distWebDir?: string;
  outFile?: string;
  manifestOutFile?: string | false;
  releaseTs?: number;
  version?: string;
}

export interface BuildBundleResult {
  outFile: string;
  sizeBytes: number;
  version: string;
  manifestPath?: string;
  manifest?: ExtensionManifest;
}

export function resolveBuildVersion(rootDir: string = DEFAULT_ROOT_DIR): string {
  const pkgPath = join(rootDir, "package.json");
  let version = "0.0.0";
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      version = pkg.version.trim();
    }
  }

  try {
    const git = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
      cwd: rootDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (git.exitCode === 0) {
      const sha = Buffer.from(git.stdout).toString("utf8").trim();
      if (/^[0-9a-f]{4,}$/i.test(sha)) {
        return `${version} (${sha})`;
      }
    }
  } catch {
    // git unavailable; fall back to package.json version
  }
  return version;
}

export function collectEmbeddedAssets(distWebDir: string): EmbeddedAssetMap {
  const absWebDir = resolve(distWebDir);
  if (!existsSync(join(absWebDir, "index.html"))) {
    throw new Error(`web/dist/index.html missing at ${absWebDir} — run \`bun run build\` first`);
  }

  const embedded: EmbeddedAssetMap = {};
  function walk(dir: string, prefix = ""): void {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = `${prefix}/${name}`;
      if (statSync(full).isDirectory()) {
        walk(full, rel);
      } else {
        const contentType = MIME_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
        embedded[rel] = {
          contentType,
          base64: readFileSync(full).toString("base64"),
        };
      }
    }
  }

  walk(absWebDir);
  return embedded;
}

function stripLeadingShebangs(source: string): string {
  let rest = source;
  while (rest.startsWith("#!")) {
    const newlineIdx = rest.indexOf("\n");
    if (newlineIdx === -1) {
      return "";
    }
    rest = rest.slice(newlineIdx + 1);
  }
  return rest;
}

export function buildBundle(options: BuildBundleOptions = {}): BuildBundleResult {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const distWebDir = resolve(options.distWebDir ?? join(rootDir, "web", "dist"));
  const outFile = resolve(options.outFile ?? join(rootDir, "dist", "tunn-chat"));
  const outDir = dirname(outFile);

  const embedded = collectEmbeddedAssets(distWebDir);
  const version = options.version ?? resolveBuildVersion(rootDir);

  mkdirSync(outDir, { recursive: true });

  const cliPath = join(rootDir, "src", "cli.ts");
  const relCli = relative(outDir, cliPath).replaceAll("\\", "/");
  const cliSpecifier = isAbsolute(relCli)
    ? cliPath.replaceAll("\\", "/")
    : relCli.startsWith(".")
      ? relCli
      : `./${relCli}`;

  const tmpEntry = join(outDir, `.bundle-entry.${process.pid}.${Date.now()}.ts`);
  const entrySource = `import { main } from ${JSON.stringify(cliSpecifier)};
const g = globalThis as unknown as {
  __TUNN_CHAT_ASSETS__: Record<string, { contentType: string; base64: string }>;
  __TUNN_CHAT_VERSION__: string;
};
g.__TUNN_CHAT_ASSETS__ = ${JSON.stringify(embedded)};
g.__TUNN_CHAT_VERSION__ = ${JSON.stringify(version)};
try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
`;

  writeFileSync(tmpEntry, entrySource, "utf8");

  try {
    const proc = Bun.spawnSync(
      [process.execPath, "build", "--target=bun", "--minify", tmpEntry, "--outfile", outFile],
      { cwd: rootDir, stdout: "inherit", stderr: "inherit" },
    );
    if (proc.exitCode !== 0) {
      throw new Error(`bun build failed with exit code ${proc.exitCode ?? 1}`);
    }
  } finally {
    rmSync(tmpEntry, { force: true });
  }

  const rawBundle = readFileSync(outFile, "utf8");
  const finalBundle = `${SHEBANG}${stripLeadingShebangs(rawBundle)}`;
  writeFileSync(outFile, finalBundle, "utf8");
  chmodSync(outFile, 0o755);

  const sizeBytes = statSync(outFile).size;
  const manifestOutFile =
    options.manifestOutFile === false
      ? undefined
      : resolve(options.manifestOutFile ?? join(outDir, "manifest.json"));

  let manifest: ExtensionManifest | undefined;
  if (manifestOutFile) {
    manifest = writeManifest({
      bundlePath: outFile,
      outPath: manifestOutFile,
      releaseTs: options.releaseTs,
    });
  }

  return {
    outFile,
    sizeBytes,
    version,
    ...(manifestOutFile ? { manifestPath: manifestOutFile } : {}),
    ...(manifest ? { manifest } : {}),
  };
}

function parseCliArgs(argv: readonly string[]): BuildBundleOptions {
  const opts: BuildBundleOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--outfile") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --outfile");
      opts.outFile = next;
    } else if (arg === "--manifest") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --manifest");
      opts.manifestOutFile = next;
    } else if (arg === "--no-manifest") {
      opts.manifestOutFile = false;
    } else if (arg === "--release-ts") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --release-ts");
      opts.releaseTs = Number(next);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (import.meta.main) {
  try {
    const res = buildBundle(parseCliArgs(process.argv.slice(2)));
    const kb = (res.sizeBytes / 1024).toFixed(1);
    console.log(`Built single-file bundle -> ${res.outFile} (${kb} KiB, version: ${res.version})`);
    if (res.manifestPath && res.manifest) {
      console.log(
        `Wrote manifest -> ${res.manifestPath} (sha256: ${res.manifest.extensions.chat.any})`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
