import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const distWebDir = join(rootDir, "web", "dist");
const outDir = join(rootDir, "dist");
const outFile = join(outDir, "tunn-sh-chat");

if (!existsSync(join(distWebDir, "index.html"))) {
  console.error("web/dist/index.html missing — run `bun run build` first");
  process.exit(1);
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const embedded: Record<string, { contentType: string; base64: string }> = {};

function collect(dir: string, prefix = ""): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = `${prefix}/${name}`;
    if (statSync(full).isDirectory()) {
      collect(full, rel);
    } else {
      const contentType = MIME_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
      embedded[rel] = {
        contentType,
        base64: readFileSync(full).toString("base64"),
      };
    }
  }
}

collect(distWebDir);
mkdirSync(outDir, { recursive: true });

const tmpEntry = join(outDir, ".compile-entry.ts");
const entrySource = `import { main } from "../src/cli.ts";
(globalThis as unknown as { __TUNN_CHAT_ASSETS__: Record<string, { contentType: string; base64: string }> }).__TUNN_CHAT_ASSETS__ = ${JSON.stringify(embedded)};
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
    [process.execPath, "build", "--compile", tmpEntry, "--outfile", outFile],
    { cwd: rootDir, stdout: "inherit", stderr: "inherit" },
  );
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode ?? 1);
  }
  console.log(`Compiled standalone binary -> ${outFile}`);
} finally {
  rmSync(tmpEntry, { force: true });
}
