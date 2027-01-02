import type { Written } from "../vendor/ovis/packages/agents/agent.ts";
import type { FilePrefixStamp } from "./agy-dedup.ts";
import { type AssetResolver, createAssetResolver } from "./assets.ts";
import { entriesHaveTextAfter, mergeChatDelta } from "./chat-merge.ts";
import { ChatService, ChatServiceError, MAX_UPLOAD_BYTES } from "./chat-service.ts";
import { MuxerClient, type MuxerClientLike } from "./muxer-client.ts";
import {
  CHAT_SERVICE_NAME,
  removeChatStateFileIfOwned,
  writeChatStateFile,
} from "./state-file.ts";
import type {
  ActionRequest,
  ChatResponse,
  CreatePaneRequest,
  ModelChangeRequest,
  QuickHealthResponse,
  ReadNowRequest,
  SendMessageOptions,
  WritingEvent,
} from "./types.ts";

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

export type WatcherChatService = Pick<ChatService, "getPaneChat"> &
  Partial<Pick<ChatService, "pollPaneState">>;

const TELLS_FLUSH_MS = 50;

interface PaneWatcher {
  subscribers: Set<(event: string, data: string) => void>;
  timer: ReturnType<typeof setInterval>;
  keepalive: ReturnType<typeof setInterval>;
  polling: boolean;
  recordPath: string | null;
  after: string | null;
  mark: string | null;
  fileStamp: FilePrefixStamp | null;
  lastSnapshot: ChatResponse | null;
  lastMetaFingerprint: string | null;
  lastFallbackFingerprint: string | null;
  lastErrorFingerprint: string | null;
  agentId: string | null;
  writesRecordPath: string | null;
  writesFn: ((screen: string) => Written | null) | null;
  writesWritten: Written | null;
  writesPart: number | null;
  writesAnchorAfter: string | null;
  stopTells: (() => void) | null;
  tellsRecordPath: string | null;
  tellsWritten: Written | null;
  tellsPart: number | null;
  tellsAnchorAfter: string | null;
  tellsFlushTimer: ReturnType<typeof setTimeout> | null;
  lastTellsFlushAt: number;
  compacts: boolean;
  lastWriting: WritingEvent | null;
  lastWritingFingerprint: string | null;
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
export const PICTURE_CACHE_CONTROL = "private, max-age=3600, immutable";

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

async function readOptionalJsonBody<T>(req: Request): Promise<Partial<T>> {
  const raw = await req.text();
  if (!raw.trim()) return {};
  try {
    const body = JSON.parse(raw) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ChatServiceError(400, "JSON body must be an object");
    }
    return body as Partial<T>;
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

function chatMetaFingerprint(chat: ChatResponse): string {
  const {
    updated_at: _updatedAt,
    entries: _entries,
    fresh: _fresh,
    before: _before,
    ...meta
  } = chat;
  return JSON.stringify(meta);
}

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isWrittenAlreadyInTranscript(
  written: Written,
  anchorAfter: string | null,
  snapshot: ChatResponse | null,
): boolean {
  const entries = snapshot?.entries ?? [];
  if (entriesHaveTextAfter(entries, anchorAfter)) {
    return true;
  }
  if (written.over) {
    const last = entries.at(-1);
    if (last?.type === "text") {
      const normLast = normalizeForMatch(last.text);
      const normWritten = normalizeForMatch(written.text);
      if (
        normWritten.length > 0 &&
        (normLast === normWritten ||
          normLast.startsWith(normWritten) ||
          normWritten.startsWith(normLast))
      ) {
        return true;
      }
    }
  }
  return false;
}

export const SSE_RETRY_MS = 500;
export const SSE_KEEPALIVE_MS = 15_000;

export interface SseSink {
  enqueue(chunk: Uint8Array): void;
  close(): void;
}

export interface PaneWatcherHub {
  attachSubscriber(tabId: string, sink: SseSink, signal: AbortSignal): () => void;
  disposeWatcherForTab(tabId: string): void;
  activeWatcherCount(): number;
  stopAll(): void;
}

export function createPaneWatcherHub(
  service: WatcherChatService,
  ssePollMs = 1_000,
): PaneWatcherHub {
  const encoder = new TextEncoder();
  const watchers = new Map<string, PaneWatcher>();

  function stopTellsFor(watcher: PaneWatcher): void {
    if (watcher.tellsFlushTimer !== null) {
      clearTimeout(watcher.tellsFlushTimer);
      watcher.tellsFlushTimer = null;
    }
    if (watcher.stopTells) {
      const stop = watcher.stopTells;
      watcher.stopTells = null;
      try {
        stop();
      } catch {
        // ignore stream teardown error
      }
    }
    watcher.tellsRecordPath = null;
    watcher.tellsWritten = null;
    watcher.tellsPart = null;
    watcher.tellsAnchorAfter = null;
  }

  function disposeWatcher(watcher: PaneWatcher): void {
    clearInterval(watcher.timer);
    clearInterval(watcher.keepalive);
    stopTellsFor(watcher);
  }

  function disposeWatcherForTab(tabId: string): void {
    const watcher = watchers.get(tabId);
    if (!watcher) return;
    watchers.delete(tabId);
    disposeWatcher(watcher);
  }

  function removeSubscriber(
    tabId: string,
    watcher: PaneWatcher,
    send: (event: string, data: string) => void,
  ): void {
    watcher.subscribers.delete(send);
    if (watcher.subscribers.size === 0) {
      disposeWatcher(watcher);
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

  function emitWritingIfChanged(tabId: string, watcher: PaneWatcher): void {
    if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;

    const usingTells = watcher.stopTells !== null;
    const written = usingTells ? watcher.tellsWritten : watcher.writesWritten;
    const anchorAfter = usingTells ? watcher.tellsAnchorAfter : watcher.writesAnchorAfter;

    let activeText = "";
    let activeAfter: string | null = null;
    if (written && written.text.trim().length > 0) {
      if (!isWrittenAlreadyInTranscript(written, anchorAfter, watcher.lastSnapshot)) {
        activeText = written.text;
        activeAfter = anchorAfter;
      }
    }

    const nextWriting: WritingEvent = {
      conversation: watcher.lastSnapshot?.conversation ?? null,
      after: activeText ? activeAfter : null,
      text: activeText,
      ...(watcher.compacts ? { compacts: true } : {}),
    };

    const hasContent = nextWriting.text.length > 0 || Boolean(nextWriting.compacts);
    const hadContent =
      watcher.lastWriting !== null &&
      (watcher.lastWriting.text.length > 0 || Boolean(watcher.lastWriting.compacts));

    if (!hasContent && !hadContent) {
      return;
    }

    const fp = JSON.stringify(nextWriting);
    if (fp === watcher.lastWritingFingerprint) {
      return;
    }
    watcher.lastWriting = nextWriting;
    watcher.lastWritingFingerprint = fp;
    broadcast(tabId, watcher, "writing", fp);
  }

  function onTellsWritten(tabId: string, watcher: PaneWatcher, written: Written | null): void {
    if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;

    if (written === null) {
      watcher.tellsWritten = null;
      watcher.tellsPart = null;
      watcher.tellsAnchorAfter = null;
      if (watcher.tellsFlushTimer !== null) {
        clearTimeout(watcher.tellsFlushTimer);
        watcher.tellsFlushTimer = null;
      }
      watcher.lastTellsFlushAt = Date.now();
      emitWritingIfChanged(tabId, watcher);
      return;
    }

    if (watcher.tellsPart !== written.part) {
      watcher.tellsPart = written.part;
      watcher.tellsAnchorAfter = watcher.lastSnapshot?.entries.at(-1)?.id ?? null;
    }
    watcher.tellsWritten = written;

    const now = Date.now();
    if (written.over || now - watcher.lastTellsFlushAt >= TELLS_FLUSH_MS) {
      if (watcher.tellsFlushTimer !== null) {
        clearTimeout(watcher.tellsFlushTimer);
        watcher.tellsFlushTimer = null;
      }
      watcher.lastTellsFlushAt = now;
      emitWritingIfChanged(tabId, watcher);
      return;
    }

    if (watcher.tellsFlushTimer === null) {
      const waitMs = Math.max(10, TELLS_FLUSH_MS - (now - watcher.lastTellsFlushAt));
      watcher.tellsFlushTimer = setTimeout(() => {
        watcher.tellsFlushTimer = null;
        watcher.lastTellsFlushAt = Date.now();
        emitWritingIfChanged(tabId, watcher);
      }, waitMs);
    }
  }

  async function pollPane(tabId: string, watcher: PaneWatcher): Promise<void> {
    if (watcher.polling || watcher.subscribers.size === 0) return;
    watcher.polling = true;
    try {
      if (service.pollPaneState) {
        const result = await service.pollPaneState(tabId, {
          recordPath: watcher.recordPath,
          after: watcher.after,
          mark: watcher.mark,
          fileStamp: watcher.fileStamp,
        });
        if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;

        const isFresh =
          result.chat.fresh ||
          watcher.lastSnapshot === null ||
          watcher.lastSnapshot.conversation !== result.chat.conversation;

        watcher.recordPath = result.recordPath;
        watcher.mark = result.mark;
        watcher.after = result.chat.after;
        watcher.fileStamp = result.fileStamp ?? null;
        watcher.lastSnapshot = mergeChatDelta(watcher.lastSnapshot, result.chat);
        watcher.lastErrorFingerprint = null;

        const metaFp = chatMetaFingerprint(result.chat);
        const shouldEmitChat =
          isFresh || result.chat.entries.length > 0 || metaFp !== watcher.lastMetaFingerprint;
        if (shouldEmitChat) {
          watcher.lastMetaFingerprint = metaFp;
          const payload = isFresh ? watcher.lastSnapshot : result.chat;
          broadcast(tabId, watcher, "chat", JSON.stringify(payload));
        }

        // Update compacting & streaming sources
        watcher.compacts = result.compacts;
        const nextAgent = result.agent;
        const nextAgentId = nextAgent?.id ?? null;

        if (nextAgent?.tells && result.recordPath) {
          if (
            watcher.tellsRecordPath !== result.recordPath ||
            watcher.agentId !== nextAgentId ||
            watcher.stopTells === null
          ) {
            stopTellsFor(watcher);
            watcher.tellsRecordPath = result.recordPath;
            try {
              watcher.stopTells = nextAgent.tells(result.recordPath, (written) => {
                onTellsWritten(tabId, watcher, written);
              });
            } catch {
              watcher.stopTells = null;
              watcher.tellsRecordPath = null;
            }
          }
          watcher.writesFn = null;
          watcher.writesRecordPath = null;
          watcher.writesWritten = null;
          watcher.writesPart = null;
          watcher.writesAnchorAfter = null;
        } else {
          if (watcher.stopTells !== null) {
            stopTellsFor(watcher);
          }
          if (nextAgent?.writes) {
            if (
              watcher.agentId !== nextAgentId ||
              watcher.writesRecordPath !== result.recordPath ||
              watcher.writesFn === null
            ) {
              try {
                watcher.writesFn = nextAgent.writes();
              } catch {
                watcher.writesFn = null;
              }
              watcher.writesRecordPath = result.recordPath;
              watcher.writesWritten = null;
              watcher.writesPart = null;
              watcher.writesAnchorAfter = null;
            }
            let written: Written | null = null;
            if (watcher.writesFn && result.screen) {
              try {
                written = watcher.writesFn(result.screen);
              } catch {
                written = null;
              }
            }
            if (written === null) {
              watcher.writesWritten = null;
              watcher.writesPart = null;
              watcher.writesAnchorAfter = null;
            } else {
              if (watcher.writesPart !== written.part) {
                watcher.writesPart = written.part;
                watcher.writesAnchorAfter = watcher.lastSnapshot?.entries.at(-1)?.id ?? null;
              }
              watcher.writesWritten = written;
            }
          } else {
            watcher.writesFn = null;
            watcher.writesRecordPath = null;
            watcher.writesWritten = null;
            watcher.writesPart = null;
            watcher.writesAnchorAfter = null;
          }
        }

        watcher.agentId = nextAgentId;
        emitWritingIfChanged(tabId, watcher);
        return;
      }

      // Fallback path for stub services implementing only `getPaneChat`
      const chat = await service.getPaneChat(tabId);
      if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;
      const fp = chatFingerprint(chat as unknown as Record<string, unknown>);
      watcher.lastSnapshot = chat;
      watcher.lastErrorFingerprint = null;
      if (fp !== watcher.lastFallbackFingerprint) {
        watcher.lastFallbackFingerprint = fp;
        broadcast(tabId, watcher, "chat", JSON.stringify(chat));
      }
    } catch (error) {
      if (watchers.get(tabId) !== watcher || watcher.subscribers.size === 0) return;
      const msg = error instanceof Error ? error.message : String(error);
      const status = error instanceof ChatServiceError ? error.status : 500;
      if (status === 404) {
        stopTellsFor(watcher);
        watcher.recordPath = null;
        watcher.after = null;
        watcher.mark = null;
        watcher.fileStamp = null;
        watcher.lastSnapshot = null;
        watcher.lastMetaFingerprint = null;
        watcher.agentId = null;
        watcher.writesFn = null;
        watcher.writesRecordPath = null;
        watcher.writesWritten = null;
        watcher.writesPart = null;
        watcher.writesAnchorAfter = null;
        watcher.compacts = false;
        watcher.lastWriting = null;
        watcher.lastWritingFingerprint = null;
      }
      const errFp = `error:${status}:${msg}`;
      if (errFp !== watcher.lastErrorFingerprint) {
        watcher.lastErrorFingerprint = errFp;
        watcher.lastFallbackFingerprint = errFp;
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
        polling: false,
        recordPath: null,
        after: null,
        mark: null,
        fileStamp: null,
        lastSnapshot: null,
        lastMetaFingerprint: null,
        lastFallbackFingerprint: null,
        lastErrorFingerprint: null,
        agentId: null,
        writesRecordPath: null,
        writesFn: null,
        writesWritten: null,
        writesPart: null,
        writesAnchorAfter: null,
        stopTells: null,
        tellsRecordPath: null,
        tellsWritten: null,
        tellsPart: null,
        tellsAnchorAfter: null,
        tellsFlushTimer: null,
        lastTellsFlushAt: 0,
        compacts: false,
        lastWriting: null,
        lastWritingFingerprint: null,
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

    // Deliver a complete `fresh: true` initial snapshot immediately to this new subscriber.
    if (watcher.lastSnapshot) {
      send("chat", JSON.stringify(watcher.lastSnapshot));
      if (
        !closed &&
        watcher.lastWriting &&
        (watcher.lastWriting.text.length > 0 || Boolean(watcher.lastWriting.compacts))
      ) {
        send("writing", JSON.stringify(watcher.lastWriting));
      }
    } else if (!watcher.polling) {
      void pollPane(tabId, watcher);
    }

    return cleanup;
  }

  return {
    attachSubscriber,
    disposeWatcherForTab,
    activeWatcherCount() {
      return watchers.size;
    },
    stopAll() {
      for (const watcher of watchers.values()) {
        disposeWatcher(watcher);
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
        if (req.method === "GET") {
          return jsonResponse(await service.listPanes());
        }
        if (req.method === "POST") {
          const body = await readOptionalJsonBody<CreatePaneRequest>(req);
          return jsonResponse(await service.createPane(body));
        }
        return methodNotAllowed("GET, POST");
      }

      const paneItemMatch = /^\/api\/panes\/([^/]+)$/.exec(pathname);
      if (paneItemMatch) {
        if (req.method !== "DELETE") return methodNotAllowed("DELETE");
        let tabId: string;
        try {
          tabId = decodeURIComponent(paneItemMatch[1]!);
        } catch {
          return jsonResponse({ error: "Invalid pane id encoding" }, 400);
        }
        const closed = await service.closePane(tabId);
        hub.disposeWatcherForTab(tabId);
        return jsonResponse(closed);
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
        const before = url.searchParams.get("before");
        return jsonResponse(
          await service.getHelperChat(tabId, taskId, before !== null ? { before } : undefined),
        );
      }

      const pictureMatch = /^\/api\/panes\/([^/]+)\/chat\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (pictureMatch) {
        if (req.method !== "GET") return methodNotAllowed("GET");
        let tabId: string;
        let entryId: string;
        let rawIndex: string;
        try {
          tabId = decodeURIComponent(pictureMatch[1]!);
          entryId = decodeURIComponent(pictureMatch[2]!);
          rawIndex = decodeURIComponent(pictureMatch[3]!);
        } catch {
          return jsonResponse({ error: "Invalid path encoding" }, 400);
        }
        if (!/^\d+$/.test(rawIndex)) {
          return jsonResponse({ error: "Picture index must be a non-negative integer" }, 400);
        }
        const index = Number(rawIndex);
        const conversation = url.searchParams.get("conversation") ?? undefined;
        const helper = url.searchParams.get("helper") ?? undefined;
        const pic = await service.getEntryPicture(tabId, entryId, index, {
          ...(conversation !== undefined ? { conversation } : {}),
          ...(helper !== undefined ? { helper } : {}),
        });
        return new Response(pic.bytes, {
          status: 200,
          headers: {
            "content-type": pic.contentType,
            "cache-control": PICTURE_CACHE_CONTROL,
            "x-content-type-options": "nosniff",
          },
        });
      }

      const detailMatch = /^\/api\/panes\/([^/]+)\/chat\/([^/]+)$/.exec(pathname);
      if (detailMatch) {
        if (req.method !== "GET") return methodNotAllowed("GET");
        let tabId: string;
        let entryId: string;
        try {
          tabId = decodeURIComponent(detailMatch[1]!);
          entryId = decodeURIComponent(detailMatch[2]!);
        } catch {
          return jsonResponse({ error: "Invalid path encoding" }, 400);
        }
        const conversation = url.searchParams.get("conversation") ?? undefined;
        const helper = url.searchParams.get("helper") ?? undefined;
        return jsonResponse(
          await service.getToolDetail(tabId, entryId, {
            ...(conversation !== undefined ? { conversation } : {}),
            ...(helper !== undefined ? { helper } : {}),
          }),
        );
      }

      const paneMatch = /^\/api\/panes\/([^/]+)\/(chat|events|send|action|now|commands|models|model|upload)$/.exec(pathname);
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
          const before = url.searchParams.get("before");
          if (helperId !== null) {
            return jsonResponse(
              await service.getHelperChat(
                tabId,
                helperId,
                before !== null ? { before } : undefined,
              ),
            );
          }
          const after = url.searchParams.get("after");
          const conversation = url.searchParams.get("conversation");
          return jsonResponse(
            await service.getPaneChat(tabId, {
              ...(before !== null ? { before } : {}),
              ...(after !== null ? { after } : {}),
              ...(conversation !== null ? { conversation } : {}),
            }),
          );
        }
        if (action === "events") {
          if (req.method !== "GET") return methodNotAllowed("GET");
          return subscribePane(tabId, req.signal);
        }
        if (action === "send") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const body = await readJsonBody<{
            text?: unknown;
            conversation?: unknown;
            over?: unknown;
          }>(req);
          if (typeof body.text !== "string") {
            return jsonResponse({ error: "Field `text` must be a string" }, 400);
          }
          if (
            body.conversation !== undefined &&
            body.conversation !== null &&
            typeof body.conversation !== "string"
          ) {
            return jsonResponse({ error: "Field `conversation` must be a string or null" }, 400);
          }
          if (
            body.over !== undefined &&
            typeof body.over !== "string" &&
            typeof body.over !== "boolean"
          ) {
            return jsonResponse({ error: "Field `over` must be a string or boolean" }, 400);
          }
          const sendOpts: SendMessageOptions = {
            ...(body.conversation !== undefined ? { conversation: body.conversation } : {}),
            ...(body.over !== undefined ? { over: body.over } : {}),
          };
          return jsonResponse(await service.sendMessage(tabId, body.text, sendOpts));
        }
        if (action === "now") {
          if (req.method !== "POST") return methodNotAllowed("POST");
          const body = await readOptionalJsonBody<ReadNowRequest>(req);
          if (body.conversation !== undefined && typeof body.conversation !== "string") {
            return jsonResponse({ error: "Field `conversation` must be a string" }, 400);
          }
          return jsonResponse(
            await service.readNow(
              tabId,
              body.conversation !== undefined ? { conversation: body.conversation } : undefined,
            ),
          );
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
        return jsonResponse(
          {
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
            ...(error.draft !== undefined ? { draft: error.draft } : {}),
            ...(error.noEnter ? { no_enter: true } : {}),
          },
          error.status,
        );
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
