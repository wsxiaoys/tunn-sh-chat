import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const rootDir = resolve(import.meta.dir, "..");
const webDir = join(rootDir, "web");
const distDir = join(webDir, "dist");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(webDir, "src", "main.tsx")],
  outdir: distDir,
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "none",
  naming: {
    entry: "app.[ext]",
    asset: "[name].[ext]",
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

copyFileSync(join(webDir, "index.html"), join(distDir, "index.html"));
console.log(`Built web UI -> ${distDir} (${result.outputs.length} bundle output(s))`);
