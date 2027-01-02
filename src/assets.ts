import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";

export interface StaticAsset {
  contentType: string;
  body: Uint8Array<ArrayBuffer>;
}

declare global {
  // Populated by the compiled binary entrypoint before starting the server.
  // eslint-disable-next-line no-var
  var __TUNN_CHAT_ASSETS__: Record<string, { contentType: string; base64: string }> | undefined;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const FALLBACK_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>tunn-sh-chat</title>
</head>
<body>
  <div id="root">Web UI not built yet. Run <code>bun run build</code>.</div>
</body>
</html>`;

export interface AssetResolver {
  get(pathname: string): StaticAsset | null;
  indexHtml(): StaticAsset;
}

function decodeEmbedded(): Map<string, StaticAsset> | null {
  const raw = globalThis.__TUNN_CHAT_ASSETS__;
  if (!raw) return null;
  const map = new Map<string, StaticAsset>();
  for (const [key, entry] of Object.entries(raw)) {
    map.set(key, {
      contentType: entry.contentType,
      body: new Uint8Array(Buffer.from(entry.base64, "base64")),
    });
  }
  return map;
}

export function createAssetResolver(distDir?: string): AssetResolver {
  const embedded = decodeEmbedded();
  const rootDir = resolve(distDir ?? join(import.meta.dir, "..", "web", "dist"));
  const fallback: StaticAsset = {
    contentType: "text/html; charset=utf-8",
    body: new TextEncoder().encode(FALLBACK_HTML),
  };

  return {
    get(pathname: string): StaticAsset | null {
      const clean = pathname.startsWith("/") ? pathname : `/${pathname}`;
      if (embedded) {
        return embedded.get(clean) ?? null;
      }
      const normalized = normalize(clean).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      if (!normalized) return null;
      const fullPath = resolve(rootDir, normalized);
      const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
      if (!fullPath.startsWith(rootPrefix) && fullPath !== rootDir) return null;
      if (!existsSync(fullPath)) return null;
      try {
        const rawBuf = readFileSync(fullPath);
        const body = new Uint8Array(rawBuf.byteLength);
        body.set(rawBuf);
        const contentType = MIME_TYPES[extname(fullPath).toLowerCase()] ?? "application/octet-stream";
        return { contentType, body };
      } catch {
        return null;
      }
    },

    indexHtml(): StaticAsset {
      return this.get("/index.html") ?? fallback;
    },
  };
}
