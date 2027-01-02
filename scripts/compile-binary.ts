import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { collectEmbeddedAssets, resolveBuildVersion } from "./build-bundle.ts";

const rootDir = resolve(import.meta.dir, "..");
const distWebDir = join(rootDir, "web", "dist");

let outFile = join(rootDir, "dist", "tunn-sh-chat");
const cliArgs = process.argv.slice(2);
for (let i = 0; i < cliArgs.length; i++) {
  if (cliArgs[i] === "--outfile") {
    const next = cliArgs[++i];
    if (!next) {
      console.error("Missing value for --outfile");
      process.exit(1);
    }
    outFile = resolve(next);
  } else {
    console.error(`Unknown argument: ${cliArgs[i]}`);
    process.exit(1);
  }
}

const embedded = collectEmbeddedAssets(distWebDir);
const version = resolveBuildVersion(rootDir);
const outDir = dirname(outFile);
mkdirSync(outDir, { recursive: true });

const cliPath = join(rootDir, "src", "cli.ts");
const relCli = relative(outDir, cliPath).replaceAll("\\", "/");
const cliSpecifier = isAbsolute(relCli)
  ? cliPath.replaceAll("\\", "/")
  : relCli.startsWith(".")
    ? relCli
    : `./${relCli}`;

const tmpEntry = join(outDir, `.compile-entry.${process.pid}.ts`);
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
