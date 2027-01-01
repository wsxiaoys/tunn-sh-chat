import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_ROOT_DIR = resolve(import.meta.dir, "..");
const HASH_LENGTH = 10;

export interface BuildWebOptions {
  rootDir?: string;
  distDir?: string;
}

export interface BuildWebResult {
  distDir: string;
  jsFile: string;
  cssFile: string;
  outputCount: number;
}

export function contentHash(bytes: Uint8Array, length = HASH_LENGTH): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, length);
}

export function rewriteIndexHtml(
  html: string,
  assets: { jsFile: string; cssFile: string },
): string {
  const cssFile = assets.cssFile.replace(/^\/+/, "");
  const jsFile = assets.jsFile.replace(/^\/+/, "");

  let cssMatches = 0;
  const withCss = html.replace(/href=(["'])\/app\.css\1/g, (_match, quote: string) => {
    cssMatches++;
    return `href=${quote}/${cssFile}${quote}`;
  });
  if (cssMatches !== 1) {
    throw new Error(
      `Expected exactly 1 /app.css stylesheet reference in web/index.html, found ${cssMatches}`,
    );
  }

  let jsMatches = 0;
  const withJs = withCss.replace(/src=(["'])\/app\.js\1/g, (_match, quote: string) => {
    jsMatches++;
    return `src=${quote}/${jsFile}${quote}`;
  });
  if (jsMatches !== 1) {
    throw new Error(
      `Expected exactly 1 /app.js script reference in web/index.html, found ${jsMatches}`,
    );
  }

  return withJs;
}

function hashAndRenameAsset(distDir: string, baseName: string, ext: "js" | "css"): string {
  const srcPath = join(distDir, `${baseName}.${ext}`);
  if (!existsSync(srcPath)) {
    throw new Error(`Expected built asset ${srcPath} to exist`);
  }
  const hash = contentHash(readFileSync(srcPath));
  const hashedFile = `${baseName}.${hash}.${ext}`;
  renameSync(srcPath, join(distDir, hashedFile));
  return hashedFile;
}

export async function buildWeb(options: BuildWebOptions = {}): Promise<BuildWebResult> {
  const rootDir = resolve(options.rootDir ?? DEFAULT_ROOT_DIR);
  const webDir = join(rootDir, "web");
  const distDir = resolve(options.distDir ?? join(webDir, "dist"));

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
    throw new Error("Bun.build failed for web UI");
  }

  const jsFile = hashAndRenameAsset(distDir, "app", "js");
  const cssFile = hashAndRenameAsset(distDir, "app", "css");

  const indexTemplate = readFileSync(join(webDir, "index.html"), "utf8");
  const rewrittenHtml = rewriteIndexHtml(indexTemplate, { jsFile, cssFile });
  writeFileSync(join(distDir, "index.html"), rewrittenHtml, "utf8");

  return {
    distDir,
    jsFile,
    cssFile,
    outputCount: result.outputs.length,
  };
}

if (import.meta.main) {
  try {
    const { distDir, jsFile, cssFile, outputCount } = await buildWeb();
    console.log(
      `Built web UI -> ${distDir} (${outputCount} bundle output(s): ${jsFile}, ${cssFile})`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
