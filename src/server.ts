import { type AssetResolver, createAssetResolver } from "./assets.ts";
import { ChatService, ChatServiceError, MAX_UPLOAD_BYTES } from "./chat-service.ts";
import { MuxerClient, type MuxerClientLike } from "./muxer-client.ts";
import {
  CHAT_SERVICE_NAME,
  removeChatStateFileIfOwned,
  writeChatStateFile,
} from "./state-file.ts";
import type { ActionRequest, ModelChangeRequest, QuickHealthResponse } from "./types.ts";

export interface ServerOptions {
  host?: string;
  port?: number;
  sockPath?: string;
  stateFile?: string | null;
  muxer?: MuxerClientLike;
  service?: ChatService;
  assets?: AssetResolver;
  distDir?: string;
  ssePollMs?: number;
}

export interface RunningServer {
  readonly url: string;
  readonly port: number;
  readonly host: string;
  readonly service: ChatService;
  stop(): void;
}

interface PaneWatcher {
  subscribers: Set<(event: string, data: string) => void>;
  timer: ReturnType<typeof setInterval>;
  keepalive: ReturnType<typeof setInterval>;
  lastFingerprint: string | null;
  polling: boolean;
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed(allow: string): Response {
  return jsonResponse({ error: "Method not allowed" }, 405, { allow });
}

export const HTML_CACHE_CONTROL = "no-cache, no-store, must-revalidate";
export const IMMUTABLE_ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const UNHASHED_ASSET_CACHE_CONTROL = "no-cache";

const HASHED_ASSET_RE = /(?:^|\/)[^/]+\.[0-9a-f]{8,}\.(js|css)$/i;
const INDEX_HTML_RE = /(?:^|\/)index\.html$/i;

export function staticAssetCacheControl(pathname: string): string {
  if (INDEX_HTML_RE.test(pathname)) {
    return HTML_CACHE_CONTROL;
  }
  if (HASHED_ASSET_RE.test(pathname)) {
    return IMMUTABLE_ASSET_CACHE_CONTROL;
  }
  return UNHASHED_ASSET_CACHE_CONTROL;
}

async function readJsonBody<T>(req: Request): Promise<T> {
  try {
    const body = (await req.json()) as unknown;
    if (!body || typeof body !== "object") {
      throw new ChatServiceError(400, "JSON body must be an object");
    }
    return body as T;
  } catch (error) {
    if (error instanceof ChatServiceError) throw error;
    throw new ChatServiceError(400, "Invalid JSON request body");
  }
}

async function readBoundedBody(req: Request, maxBytes: number): Promise<Uint8Array> {
  const clHeader = req.headers.get("content-length");
  if (clHeader !== null) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new ChatServiceError(413, `Upload exceeds ${maxBytes} byte limit`);
    }
  }
  if (!req.body) {
    return new Uint8Array(0);
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ChatServiceError(413, `Upload exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function chatFingerprint(payload: Record<string, unknown>): string {
  const { updated_at: _ignored, ...stable } = payload;
  return JSON.stringify(stable);
}

export const SSE_RETRY_MS = 500;
export const SSE_KEEPALIVE_MS = 15_000;

export interface SseSink {
  enqueue(chunk: Uint8Array): void;
  close(): void;
}

export interface PaneWatcherHub {
  attachSubscriber(tabId: string, sink: SseSink, signal: AbortSignal): () => void;
  activeWatcherCount(): number;
  stopAll(): void;
}

export function createPaneWatcherHub(
  service: Pick<ChatService, "getPaneChat">,
  ssePollMs = 1_000,
): PaneWatcherHub {
  const encoder = new TextEncoder();
  const watchers = new Map<string, PaneWatcher>();

  function removeSubscriber(
    tabId: string,
    watcher: PaneWatcher,
    send: (event: string, data: string) => void,
  ): void {
    watcher.subscribers.delete(send);
    if (watcher.subscribers.size === 0) {
      clearInterval(watcher.timer);
      clearInterval(watcher.keepalive);
      if (watchers.get(tabId) === watcher) {
        watchers.delete(tabId);
      }
    }
  }

  function broadcast(tabId: string, watcher: PaneWatcher, event: string, data: string): void {
    for (const send of [...watcher.subscribers]) {
      try {
        send(event, data);
      } catch {
        removeSubscriber(tabId, watcher, send);
      }
    }
  }

  async function pollPane(tabId: string, watcher: PaneWatcher): Promise<void> {
    if (watcher.polling || watcher.subscribers.size === 0) return;
    watcher.polling = true;
    try {
      const chat = await service.getPaneChat(tabId);
      if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;
      const fp = chatFingerprint(chat as unknown as Record<string, unknown>);
      if (fp !== watcher.lastFingerprint) {
        watcher.lastFingerprint = fp;
        broadcast(tabId, watcher, "chat", JSON.stringify(chat));
      }
    } catch (error) {
      if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;
      const msg = error instanceof Error ? error.message : String(error);
      const status = error instanceof ChatServiceError ? error.status : 500;
      const errFp = `error:${status}:${msg}`;
      if (errFp !== watcher.lastFingerprint) {
        watcher.lastFingerprint = errFp;
        broadcast(tabId, watcher, "error", JSON.stringify({ error: msg, status }));
      }
    } finally {
      watcher.polling = false;
    }
  }

  function attachSubscriber(tabId: string, sink: SseSink, signal: AbortSignal): () => void {
    let closed = false;
    let attachedWatcher: PaneWatcher | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", onAbort);
      if (attachedWatcher) {
        removeSubscriber(tabId, attachedWatcher, send);
        attachedWatcher = null;
      }
      try {
        sink.close();
      } catch {
        // already closed
      }
    };

    const onAbort = () => {
      cleanup();
    };

    const writeRaw = (chunk: string) => {
      if (closed) return;
      try {
        sink.enqueue(encoder.encode(chunk));
      } catch {
        cleanup();
      }
    };

    const send = (event: string, data: string) => {
      writeRaw(`event: ${event}\ndata: ${data}\n\n`);
    };

    if (signal.aborted) {
      cleanup();
      return cleanup;
    }

    writeRaw(`retry: ${SSE_RETRY_MS}\n\n`);
    if (closed) {
      return cleanup;
    }

    let watcher = watchers.get(tabId);
    if (!watcher) {
      const created: PaneWatcher = {
        subscribers: new Set(),
        lastFingerprint: null,
        polling: false,
        timer: setInterval(() => {
          void pollPane(tabId, created);
        }, ssePollMs),
        keepalive: setInterval(() => {
          broadcast(tabId, created, "ping", "{}");
        }, SSE_KEEPALIVE_MS),
      };
      watchers.set(tabId, created);
      watcher = created;
    }
    attachedWatcher = watcher;
    watcher.subscribers.add(send);

    signal.addEventListener("abort", onAbort, { once: true });

    // Send initial snapshot immediately for this new subscriber
    void service
      .getPaneChat(tabId)
      .then((chat) => {
        if (closed) return;
        const fp = chatFingerprint(chat as unknown as Record<string, unknown>);
        if (watchers.get(tabId) === watcher) {
          watcher.lastFingerprint = fp;
        }
        send("chat", JSON.stringify(chat));
      })
      .catch((error) => {
        if (closed) return;
        const msg = error instanceof Error ? error.message : String(error);
        const status = error instanceof ChatServiceError ? error.status : 500;
        send("error", JSON.stringify({ error: msg, status }));
      });

    return cleanup;
  }

  return {
    attachSubscriber,
    activeWatcherCount() {
      return watchers.size;
    },
    stopAll() {
      for (const watcher of watchers.values()) {
        clearInterval(watcher.timer);
        clearInterval(watcher.keepalive);
      }
      watchers.clear();
    },
  };
}

export function startServer(options: ServerOptions = {}): RunningServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7318;
  const stateFile = options.stateFile?.trim() || null;
  const service =
    options.service ?? new ChatService(options.muxer ?? new MuxerClient({ sockPath: options.sockPath }));
  const assets = options.assets ?? createAssetResolver(options.distDir);
  const ssePollMs = options.ssePollMs ?? 1_000;

  const hub = createPaneWatcherHub(service, ssePollMs);

  function subscribePane(tabId: string, signal: AbortSignal): Response {
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        cleanup = hub.attachSubscriber(tabId, controller, signal);
      },
      cancel() {
        cleanup?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  async function handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;

    try {
      if (pathname === "/api/health") {
        if (req.method !== "GET") return methodNotAllowed("GET");
        const quick = url.searchParams.get("quick");
        if (quick === "1" || quick === "true") {
          const payload: QuickHealthResponse = {
            ok: true,
            service: CHAT_SERVICE_NAME,
            pid: process.pid,
            sock_path: service.sockPath,
          };
          return jsonResponse(payload);
        }
        return jsonResponse(await service.health());
      }

      if (pathname === "/api/panes") {
        if (req.method !== "GET") return methodNotAllowed("GET");
        return jsonResponse(await service.listPanes());
      }

      const taskChatMatch = /^\/api\/panes\/([^/]+)\/tasks\/([^/]+)\/chat$/.exec(pathname);
      if (taskChatMatch) {
        if (req.method !== "GET") return methodNotAllowed("GET");
        let tabId: string;
        let taskId: string;
        try {
          tabId = decodeURIComponent(taskChatMatch[1]!);
          taskId = decodeURIComponent(taskChatMatch[2]!);
        } catch {
          return jsonResponse({ error: "Invalid pane or task id encoding" }, 400);
        }
        return jsonResponse(await service.getHelperChat(tabId, taskId));
      }

      const paneMatch = /^\/api\/panes\/([^/]+)\/(chat|events|send|action|commands|models|model|upload)$/.exec(pathname);
      if (paneMatch) {
        let tabId: string;
        try {
          tabId = decodeURIComponent(paneMatch[1]!);
        } catch {
          return jsonResponse({ error: "Invalid pane id encoding" }, 400);
        }
        const action = paneMatch[2]!;

        if (action === "chat") {
          if (req.method !== "GET") return methodNotAllowed("GET");
          const helperId = url.searchParams.get("helper");
          if (helperId !== null) {
            return jsonResponse(await service.getHelperChat(tabId, helperId));
          }
          return jsonResponse(await service.getPaneChat(tabId));
        }
        if (action === "events") {
          if (req.method !== "GET") return methodNotAllowed("GET");
          return subscribePane(tabId, req.signal);
        }
        if (action === "send") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const body = await readJsonBody<{ text?: unknown }>(req);
          if (typeof body.text !== "string") {
            return jsonResponse({ error: "Field `text` must be a string" }, 400);
          }
          return jsonResponse(await service.sendMessage(tabId, body.text));
        }
        if (action === "commands") {
          if (req.method !== "GET") return methodNotAllowed("GET");
          return jsonResponse(await service.listCommands(tabId));
        }
        if (action === "models") {
          if (req.method !== "GET") return methodNotAllowed("GET");
          return jsonResponse(await service.listModels(tabId));
        }
        if (action === "model") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const body = await readJsonBody<ModelChangeRequest>(req);
          return jsonResponse(await service.changeModel(tabId, body));
        }
        if (action === "action") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const body = await readJsonBody<ActionRequest>(req);
          return jsonResponse(await service.sendAction(tabId, body));
        }
        if (action === "upload") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const rawName = url.searchParams.get("name") ?? "";
          const bytes = await readBoundedBody(req, MAX_UPLOAD_BYTES);
          return jsonResponse(await service.uploadFile(tabId, rawName, bytes));
        }
      }

      if (pathname.startsWith("/api/")) {
        return jsonResponse({ error: "Not found" }, 404);
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        return methodNotAllowed("GET, HEAD");
      }

      // Serve static built asset if it exists
      if (pathname !== "/" && !pathname.startsWith("/pane/")) {
        const asset = assets.get(pathname);
        if (asset) {
          return new Response(asset.body, {
            status: 200,
            headers: {
              "content-type": asset.contentType,
              "cache-control": staticAssetCacheControl(pathname),
            },
          });
        }
      }

      // SPA fallback for `/`, `/pane/:id`, etc.
      const index = assets.indexHtml();
      return new Response(index.body, {
        status: 200,
        headers: {
          "content-type": index.contentType,
          "cache-control": HTML_CACHE_CONTROL,
        },
      });
    } catch (error) {
      if (error instanceof ChatServiceError) {
        return jsonResponse({ error: error.message }, error.status);
      }
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse({ error: message }, 500);
    }
  }

  const bunServer = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 120,
    fetch: handleRequest,
  });

  const actualPort = bunServer.port ?? port;
  const resolvedHost = bunServer.hostname ?? host;

  let stateWritten = false;
  let stateCleaned = false;
  const cleanupStateFile = () => {
    if (stateCleaned || !stateWritten || !stateFile) return;
    stateCleaned = true;
    removeChatStateFileIfOwned(stateFile, { pid: process.pid, port: actualPort });
  };

  if (stateFile) {
    try {
      writeChatStateFile(stateFile, {
        service: CHAT_SERVICE_NAME,
        pid: process.pid,
        port: actualPort,
        host: resolvedHost,
        started_at: new Date().toISOString(),
      });
      stateWritten = true;
      process.once("exit", cleanupStateFile);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`Warning: failed to write state file ${stateFile}: ${msg}`);
    }
  }

  let stopped = false;

  return {
    url: `http://${resolvedHost}:${actualPort}`,
    port: actualPort,
    host: resolvedHost,
    service,
    stop() {
      if (stopped) return;
      stopped = true;
      process.off("exit", cleanupStateFile);
      cleanupStateFile();
      hub.stopAll();
      bunServer.stop(true);
    },
  };
}
