import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildWeb, contentHash, rewriteIndexHtml } from "../scripts/build-web.ts";
import {
  HTML_CACHE_CONTROL,
  IMMUTABLE_ASSET_CACHE_CONTROL,
  startServer,
} from "../src/server.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("rewriteIndexHtml", () => {
  it("rewrites /app.css and /app.js references to hashed filenames without mutating surrounding HTML", () => {
    const template = [
      "<!doctype html>",
      "<html><head>",
      '<script>window.__boot = true;</script>',
      '<link rel="stylesheet" href="/app.css" />',
      "</head><body>",
      '<div id="root"></div>',
      '<script type="module" src="/app.js"></script>',
      "</body></html>",
    ].join("\n");

    const rewritten = rewriteIndexHtml(template, {
      cssFile: "app.0123456789.css",
      jsFile: "app.abcdef0123.js",
    });

    expect(rewritten).toContain('<link rel="stylesheet" href="/app.0123456789.css" />');
    expect(rewritten).toContain('<script type="module" src="/app.abcdef0123.js"></script>');
    expect(rewritten).toContain("<script>window.__boot = true;</script>");
    expect(rewritten).not.toContain('href="/app.css"');
    expect(rewritten).not.toContain('src="/app.js"');
  });

  it("throws loudly if /app.css or /app.js is missing or duplicated", () => {
    expect(() =>
      rewriteIndexHtml('<script type="module" src="/app.js"></script>', {
        cssFile: "app.0123456789.css",
        jsFile: "app.abcdef0123.js",
      }),
    ).toThrow(/\/app\.css/);

    expect(() =>
      rewriteIndexHtml('<link rel="stylesheet" href="/app.css" />', {
        cssFile: "app.0123456789.css",
        jsFile: "app.abcdef0123.js",
      }),
    ).toThrow(/\/app\.js/);

    expect(() =>
      rewriteIndexHtml(
        '<link rel="stylesheet" href="/app.css" /><link rel="stylesheet" href="/app.css" /><script src="/app.js"></script>',
        {
          cssFile: "app.0123456789.css",
          jsFile: "app.abcdef0123.js",
        },
      ),
    ).toThrow(/\/app\.css/);
  });
});

describe("buildWeb", () => {
  it("cleans stale dist files, emits content-hashed JS/CSS, rewrites dist/index.html, and serves with immutable headers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunn-chat-build-"));
    cleanupDirs.push(dir);
    const distDir = join(dir, "dist");
    mkdirSync(distDir, { recursive: true });

    // Pre-seed stale hashed assets that must be cleaned before bundling
    writeFileSync(join(distDir, "app.0000000000.js"), "stale-js");
    writeFileSync(join(distDir, "app.0000000000.css"), "stale-css");
    writeFileSync(join(distDir, "stale.txt"), "stale");

    const result = await buildWeb({ distDir });

    expect(result.jsFile).toMatch(/^app\.[0-9a-f]{10}\.js$/);
    expect(result.cssFile).toMatch(/^app\.[0-9a-f]{10}\.css$/);

    const files = readdirSync(distDir).sort();
    expect(files).toEqual([result.cssFile, result.jsFile, "index.html"].sort());
    expect(existsSync(join(distDir, "app.0000000000.js"))).toBe(false);
    expect(existsSync(join(distDir, "app.0000000000.css"))).toBe(false);
    expect(existsSync(join(distDir, "app.js"))).toBe(false);
    expect(existsSync(join(distDir, "app.css"))).toBe(false);

    // Content hash in filename matches actual SHA-256 of emitted bytes
    const jsBytes = readFileSync(join(distDir, result.jsFile));
    const cssBytes = readFileSync(join(distDir, result.cssFile));
    expect(jsBytes.byteLength).toBeGreaterThan(0);
    expect(cssBytes.byteLength).toBeGreaterThan(0);
    expect(result.jsFile).toBe(`app.${contentHash(jsBytes)}.js`);
    expect(result.cssFile).toBe(`app.${contentHash(cssBytes)}.css`);

    // Built index.html points to exact hashed assets, while source web/index.html stays untouched
    const builtHtml = readFileSync(join(distDir, "index.html"), "utf8");
    expect(builtHtml).toContain(`href="/${result.cssFile}"`);
    expect(builtHtml).toContain(`src="/${result.jsFile}"`);
    expect(builtHtml).not.toContain('href="/app.css"');
    expect(builtHtml).not.toContain('src="/app.js"');

    const sourceHtml = readFileSync(resolve(import.meta.dir, "..", "web", "index.html"), "utf8");
    expect(sourceHtml).toContain('href="/app.css"');
    expect(sourceHtml).toContain('src="/app.js"');

    // End-to-end check: server serves built HTML fresh and hashed assets immutably
    const srv = startServer({
      port: 0,
      sockPath: join(dir, "absent.sock"),
      distDir,
    });
    try {
      const rootRes = await fetch(`${srv.url}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("cache-control")).toBe(HTML_CACHE_CONTROL);
      const html = await rootRes.text();
      const cssMatch = /href="(\/app\.[0-9a-f]{10}\.css)"/.exec(html);
      const jsMatch = /src="(\/app\.[0-9a-f]{10}\.js)"/.exec(html);
      expect(cssMatch?.[1]).toBe(`/${result.cssFile}`);
      expect(jsMatch?.[1]).toBe(`/${result.jsFile}`);

      const cssRes = await fetch(`${srv.url}${cssMatch![1]}`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toContain("text/css");
      expect(cssRes.headers.get("cache-control")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);

      const jsRes = await fetch(`${srv.url}${jsMatch![1]}`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain("javascript");
      expect(jsRes.headers.get("cache-control")).toBe(IMMUTABLE_ASSET_CACHE_CONTROL);
    } finally {
      srv.stop();
    }
  });
});
