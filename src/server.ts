import { type AssetResolver, createAssetResolver } from "./assets.ts";
import { ChatService, ChatServiceError } from "./chat-service.ts";
import { MuxerClient, type MuxerClientLike } from "./muxer-client.ts";
import type { ActionRequest } from "./types.ts";

export interface ServerOptions {
  host?: string;
  port?: number;
  sockPath?: string;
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

function chatFingerprint(payload: Record<string, unknown>): string {
  const { updated_at: _ignored, ...stable } = payload;
  return JSON.stringify(stable);
}

export function startServer(options: ServerOptions = {}): RunningServer {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7318;
  const muxer = options.muxer ?? new MuxerClient({ sockPath: options.sockPath });
  const service = options.service ?? new ChatService(muxer);
  const assets = options.assets ?? createAssetResolver(options.distDir);
  const ssePollMs = options.ssePollMs ?? 1_000;

  const watchers = new Map<string, PaneWatcher>();

  function broadcast(watcher: PaneWatcher, event: string, data: string): void {
    for (const send of watcher.subscribers) {
      try {
        send(event, data);
      } catch {
        watcher.subscribers.delete(send);
      }
    }
  }

  async function pollPane(tabId: string, watcher: PaneWatcher): Promise<void> {
    if (watcher.polling || watcher.subscribers.size === 0) return;
    watcher.polling = true;
    try {
      const chat = await service.getPaneChat(tabId);
      const fp = chatFingerprint(chat as unknown as Record<string, unknown>);
      if (fp !== watcher.lastFingerprint) {
        watcher.lastFingerprint = fp;
        broadcast(watcher, "chat", JSON.stringify(chat));
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = error instanceof ChatServiceError ? error.status : 500;
      const errFp = `error:${status}:${msg}`;
      if (errFp !== watcher.lastFingerprint) {
        watcher.lastFingerprint = errFp;
        broadcast(watcher, "error", JSON.stringify({ error: msg, status }));
      }
    } finally {
      watcher.polling = false;
    }
  }

  function subscribePane(tabId: string, signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const writeRaw = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            closed = true;
            cleanup?.();
          }
        };
        const send = (event: string, data: string) => {
          writeRaw(`event: ${event}\ndata: ${data}\n\n`);
        };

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
              for (const sub of created.subscribers) {
                try {
                  sub("ping", "{}");
                } catch {
                  created.subscribers.delete(sub);
                }
              }
            }, 15_000),
          };
          watchers.set(tabId, created);
          watcher = created;
        }
        watcher.subscribers.add(send);

        cleanup = () => {
          if (closed) return;
          closed = true;
          const active = watchers.get(tabId);
          if (active) {
            active.subscribers.delete(send);
            if (active.subscribers.size === 0) {
              clearInterval(active.timer);
              clearInterval(active.keepalive);
              watchers.delete(tabId);
            }
          }
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        signal.addEventListener("abort", () => cleanup?.(), { once: true });

        // Send initial snapshot immediately for this new subscriber
        void service
          .getPaneChat(tabId)
          .then((chat) => {
            if (closed) return;
            const fp = chatFingerprint(chat as unknown as Record<string, unknown>);
            if (watcher) watcher.lastFingerprint = fp;
            send("chat", JSON.stringify(chat));
          })
          .catch((error) => {
            if (closed) return;
            const msg = error instanceof Error ? error.message : String(error);
            const status = error instanceof ChatServiceError ? error.status : 500;
            send("error", JSON.stringify({ error: msg, status }));
          });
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
        return jsonResponse(await service.health());
      }

      if (pathname === "/api/panes") {
        if (req.method !== "GET") return methodNotAllowed("GET");
        return jsonResponse(await service.listPanes());
      }

      const paneMatch = /^\/api\/panes\/([^/]+)\/(chat|events|send|action)$/.exec(pathname);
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
        if (action === "action") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const body = await readJsonBody<ActionRequest>(req);
          return jsonResponse(await service.sendAction(tabId, body));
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
              "cache-control": pathname.includes("index.html")
                ? "no-cache"
                : "public, max-age=300",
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
          "cache-control": "no-cache",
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

  return {
    url: `http://${resolvedHost}:${actualPort}`,
    port: actualPort,
    host: resolvedHost,
    service,
    stop() {
      for (const watcher of watchers.values()) {
        clearInterval(watcher.timer);
        clearInterval(watcher.keepalive);
      }
      watchers.clear();
      bunServer.stop(true);
    },
  };
}
