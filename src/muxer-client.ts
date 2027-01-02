import { homedir } from "node:os";
import { join, win32 } from "node:path";
import type { NodeStats } from "./types.ts";

export interface MuxerTabStatus {
  state: string;
  kind?: string;
  msg?: string;
  prev_msg?: boolean;
  since?: string;
}

export interface MuxerForeground {
  pid?: number;
  name?: string;
  argv?: string[];
  cwd?: string;
}

export interface MuxerTab {
  id: string;
  title: string;
  app: string;
  workspace: string;
  workspace_label: string;
  cwd: string;
  cwd_label: string;
  active: boolean;
  status?: MuxerTabStatus;
  foreground?: MuxerForeground;
}

export interface MuxerHarnessInfo {
  id: string;
  label: string;
}

export interface MuxerTabsResponse {
  muxer: string;
  tabs: MuxerTab[];
  home?: string;
  harnesses?: MuxerHarnessInfo[];
}

export interface MuxerCreateTabRequest {
  cwd?: string;
  workspace?: string;
  harness?: string;
  prompt?: string;
}

export interface MuxerCreateTabResponse {
  id: string;
}

export interface MuxerCloseTabResponse {
  ok: boolean;
  fallback_id?: string;
}

export interface MuxerScreenResponse {
  id: string;
  ansi: boolean;
  screen: string;
}

export interface MuxerInputRequest {
  text?: string;
  keys?: string[];
  submit?: boolean;
  interrupt?: boolean;
}

export interface MuxerInputResponse {
  ok: boolean;
}

export interface MuxerNodeStatus {
  node?: string;
  room?: string;
  stats?: NodeStats;
}

function parseStatPercent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return -1;
  }
  return Math.min(100, Math.round(value)) || 0;
}

export function parseNodeStats(raw: unknown): NodeStats | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const cpu = parseStatPercent(obj["cpu"]);
  const mem = parseStatPercent(obj["mem"]);
  const disk = parseStatPercent(obj["disk"]);
  if (cpu < 0 && mem < 0 && disk < 0) {
    return undefined;
  }
  return { cpu, mem, disk };
}

export type MuxerErrorKind =
  | "offline"
  | "not_found"
  | "not_implemented"
  | "bad_request"
  | "http_error"
  | "invalid_response";

export class MuxerClientError extends Error {
  readonly kind: MuxerErrorKind;
  readonly status?: number;
  readonly sockPath: string;

  constructor(
    kind: MuxerErrorKind,
    message: string,
    sockPath: string,
    status?: number,
  ) {
    super(message);
    this.name = "MuxerClientError";
    this.kind = kind;
    this.sockPath = sockPath;
    this.status = status;
  }
}

export const SUPPORTED_MUXER_KEYS = new Map<string, string>([
  ["enter", "Enter"],
  ["return", "Enter"],
  ["esc", "Escape"],
  ["escape", "Escape"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
  ["tab", "Tab"],
  ["shift-tab", "Shift-Tab"],
  ["shift+tab", "Shift-Tab"],
  ["btab", "Shift-Tab"],
  ["backspace", "Backspace"],
  ["bspace", "Backspace"],
  ["delete", "Delete"],
  ["del", "Delete"],
  ["space", "Space"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "PageUp"],
  ["pgup", "PageUp"],
  ["pagedown", "PageDown"],
  ["pgdn", "PageDown"],
  ["ctrl-c", "Ctrl-C"],
  ["ctrl+c", "Ctrl-C"],
  ["c-c", "Ctrl-C"],
  ["ctrl-d", "Ctrl-D"],
  ["ctrl+d", "Ctrl-D"],
  ["c-d", "Ctrl-D"],
  ["ctrl-u", "Ctrl-U"],
  ["ctrl+u", "Ctrl-U"],
  ["c-u", "Ctrl-U"],
  ["ctrl-k", "Ctrl-K"],
  ["ctrl+k", "Ctrl-K"],
  ["c-k", "Ctrl-K"],
  ["ctrl-q", "Ctrl-Q"],
  ["ctrl+q", "Ctrl-Q"],
  ["c-q", "Ctrl-Q"],
  ["ctrl-x", "Ctrl-X"],
  ["ctrl+x", "Ctrl-X"],
  ["c-x", "Ctrl-X"],
  ["ctrl-s", "Ctrl-S"],
  ["ctrl+s", "Ctrl-S"],
  ["c-s", "Ctrl-S"],
  ["ctrl-enter", "Ctrl-Enter"],
  ["ctrl+enter", "Ctrl-Enter"],
  ["ctrl-return", "Ctrl-Enter"],
  ["ctrl+return", "Ctrl-Enter"],
  ["ctrl-end", "Ctrl-End"],
  ["ctrl+end", "Ctrl-End"],
  ["alt-enter", "Alt-Enter"],
  ["alt+enter", "Alt-Enter"],
  ["alt-return", "Alt-Enter"],
  ["alt+return", "Alt-Enter"],
  ["alt-q", "Alt-Q"],
  ["alt+q", "Alt-Q"],
]);

/** Normalize a key name into the canonical key token accepted by POST /ext/app/v1/muxer/tabs/{id}/input. */
export function normalizeMuxerKey(key: string): string | null {
  return SUPPORTED_MUXER_KEYS.get(key.trim().toLowerCase()) ?? null;
}

/**
 * Resolve the local tunn.sh daemon Unix control socket path:
 * 1. explicit `--sock <path>` or `TUNN_DAEMON_SOCK`
 * 2. `$TUNN_STATE/daemon.sock`
 * 3. `$XDG_STATE_HOME/tunn.sh/daemon.sock` (fallback `~/.local/state/tunn.sh/daemon.sock`)
 */
function readEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function joinSockPath(base: string, ...segments: string[]): string {
  if (process.platform === "win32" || /^[a-zA-Z]:\\|^\\\\/.test(base)) {
    return win32.join(base, ...segments);
  }
  return join(base, ...segments);
}

export function resolveDaemonSock(
  explicitSock?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home?: string,
): string {
  const explicit = explicitSock?.trim();
  if (explicit) return explicit;

  const envSock = readEnvCaseInsensitive(env, "TUNN_DAEMON_SOCK")?.trim();
  if (envSock) return envSock;

  const tunnState = readEnvCaseInsensitive(env, "TUNN_STATE")?.trim();
  if (tunnState) return joinSockPath(tunnState, "daemon.sock");

  const xdgState = readEnvCaseInsensitive(env, "XDG_STATE_HOME")?.trim();
  if (xdgState) return joinSockPath(xdgState, "tunn.sh", "daemon.sock");

  const resolvedHome = home ?? homedir();
  return joinSockPath(resolvedHome, ".local", "state", "tunn.sh", "daemon.sock");
}

const MAX_CSI_FORWARD_SPACES = 512;
const CSI_CURSOR_FORWARD_RE = /\x1b\[(\d*)C/g;

/**
 * Expand horizontal ANSI CSI cursor-forward sequences (`\x1b[<n>C`) into literal spaces
 * so `Bun.stripANSI()` preserves real terminal column spacing on multiplexers such as `rex`
 * without altering SGR color codes.
 */
export function expandCursorForward(screen: string): string {
  return screen.replace(CSI_CURSOR_FORWARD_RE, (_match, count: string) => {
    const parsed = count ? Number.parseInt(count, 10) : 1;
    const n = Math.min(MAX_CSI_FORWARD_SPACES, Math.max(1, Number.isFinite(parsed) ? parsed : 1));
    return " ".repeat(n);
  });
}

export const DEFAULT_MUXER_TIMEOUT_MS = 5_000;
export const DEFAULT_MUXER_INPUT_TIMEOUT_MS = 15_000;

export interface MuxerClientOptions {
  sockPath?: string;
  timeoutMs?: number;
  inputTimeoutMs?: number;
}

export interface MuxerClientLike {
  readonly sockPath: string;
  listTabs(): Promise<MuxerTabsResponse>;
  getScreen(tabId: string, opts?: { ansi?: boolean }): Promise<MuxerScreenResponse>;
  sendInput(tabId: string, req: MuxerInputRequest): Promise<MuxerInputResponse>;
  createTab?(req: MuxerCreateTabRequest): Promise<MuxerCreateTabResponse>;
  closeTab?(tabId: string): Promise<MuxerCloseTabResponse>;
  getNodeStatus?(): Promise<MuxerNodeStatus | null>;
}

/**
 * Minimal HTTP-over-Unix-socket client for tunn.sh daemon.sock `/ext/app/v1/muxer/*`.
 * Keeps tunn-sh-chat completely decoupled from individual terminal multiplexers.
 */
export class MuxerClient implements MuxerClientLike {
  readonly sockPath: string;
  readonly #timeoutMs: number;
  readonly #inputTimeoutMs: number;

  constructor(options: MuxerClientOptions = {}) {
    this.sockPath = resolveDaemonSock(options.sockPath);
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_MUXER_TIMEOUT_MS;
    this.#inputTimeoutMs =
      options.inputTimeoutMs ?? options.timeoutMs ?? DEFAULT_MUXER_INPUT_TIMEOUT_MS;
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  get inputTimeoutMs(): number {
    return this.#inputTimeoutMs;
  }

  async listTabs(): Promise<MuxerTabsResponse> {
    const data = await this.#request<unknown>("GET", "/ext/app/v1/muxer/tabs");
    if (!data || typeof data !== "object" || !Array.isArray((data as Record<string, unknown>)["tabs"])) {
      throw new MuxerClientError(
        "invalid_response",
        "Invalid /ext/app/v1/muxer/tabs response payload",
        this.sockPath,
      );
    }
    const obj = data as Record<string, unknown>;
    const home = typeof obj["home"] === "string" ? obj["home"] : undefined;
    let harnesses: MuxerHarnessInfo[] | undefined;
    if (Array.isArray(obj["harnesses"])) {
      harnesses = [];
      for (const item of obj["harnesses"]) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
        if (!id) continue;
        const label =
          typeof rec["label"] === "string" && rec["label"].trim()
            ? rec["label"].trim()
            : id;
        harnesses.push({ id, label });
      }
    }
    return {
      muxer: typeof obj["muxer"] === "string" ? obj["muxer"] : "",
      tabs: obj["tabs"] as MuxerTab[],
      ...(home !== undefined ? { home } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
    };
  }

  async createTab(req: MuxerCreateTabRequest = {}): Promise<MuxerCreateTabResponse> {
    const data = await this.#request<unknown>("POST", "/ext/app/v1/muxer/tabs", req, this.#inputTimeoutMs);
    if (!data || typeof data !== "object" || typeof (data as Record<string, unknown>)["id"] !== "string") {
      throw new MuxerClientError(
        "invalid_response",
        "Invalid /ext/app/v1/muxer/tabs create response payload",
        this.sockPath,
      );
    }
    return { id: (data as Record<string, unknown>)["id"] as string };
  }

  async closeTab(tabId: string): Promise<MuxerCloseTabResponse> {
    const path = `/ext/app/v1/muxer/tabs/${encodeURIComponent(tabId)}`;
    const data = await this.#request<unknown>("DELETE", path);
    if (!data || typeof data !== "object" || typeof (data as Record<string, unknown>)["ok"] !== "boolean") {
      throw new MuxerClientError(
        "invalid_response",
        `Invalid close response for tab ${tabId}`,
        this.sockPath,
      );
    }
    const obj = data as Record<string, unknown>;
    return {
      ok: Boolean(obj["ok"]),
      ...(typeof obj["fallback_id"] === "string" ? { fallback_id: obj["fallback_id"] } : {}),
    };
  }

  async getScreen(tabId: string, opts: { ansi?: boolean } = {}): Promise<MuxerScreenResponse> {
    const ansi = opts.ansi ?? true;
    const path = `/ext/app/v1/muxer/tabs/${encodeURIComponent(tabId)}/screen${ansi ? "?ansi=1" : ""}`;
    const data = await this.#request<unknown>("GET", path);
    if (!data || typeof data !== "object" || typeof (data as Record<string, unknown>)["screen"] !== "string") {
      throw new MuxerClientError(
        "invalid_response",
        `Invalid screen response for tab ${tabId}`,
        this.sockPath,
      );
    }
    const obj = data as Record<string, unknown>;
    return {
      id: typeof obj["id"] === "string" ? obj["id"] : tabId,
      ansi: Boolean(obj["ansi"]),
      screen: expandCursorForward(obj["screen"] as string),
    };
  }

  async sendInput(tabId: string, req: MuxerInputRequest): Promise<MuxerInputResponse> {
    const path = `/ext/app/v1/muxer/tabs/${encodeURIComponent(tabId)}/input`;
    const data = await this.#request<unknown>("POST", path, req, this.#inputTimeoutMs);
    if (!data || typeof data !== "object" || typeof (data as Record<string, unknown>)["ok"] !== "boolean") {
      throw new MuxerClientError(
        "invalid_response",
        `Invalid input response for tab ${tabId}`,
        this.sockPath,
      );
    }
    return { ok: Boolean((data as Record<string, unknown>)["ok"]) };
  }

  async getNodeStatus(): Promise<MuxerNodeStatus | null> {
    try {
      const data = await this.#request<unknown>("GET", "/v1/status");
      if (!data || typeof data !== "object") {
        return null;
      }
      const obj = data as Record<string, unknown>;
      const node = typeof obj["node"] === "string" ? obj["node"].trim() : "";
      const room = typeof obj["room"] === "string" ? obj["room"].trim() : "";
      const stats = parseNodeStats(obj["stats"]);
      if (!node && !room && !stats) {
        return null;
      }
      return {
        ...(node ? { node } : {}),
        ...(room ? { room } : {}),
        ...(stats ? { stats } : {}),
      };
    } catch {
      return null;
    }
  }

  async #request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeoutMs: number = this.#timeoutMs,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`http://localhost${path}`, {
        method,
        unix: this.sockPath,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      } as RequestInit & { unix: string });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new MuxerClientError(
        "offline",
        `Unable to reach daemon socket ${this.sockPath}: ${msg}`,
        this.sockPath,
      );
    }

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const serverErr =
        parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>)["error"] === "string"
          ? ((parsed as Record<string, unknown>)["error"] as string)
          : rawText.trim() || response.statusText || `HTTP ${response.status}`;

      const kind: MuxerErrorKind =
        response.status === 503
          ? "offline"
          : response.status === 404
            ? "not_found"
            : response.status === 501 || response.status === 405
              ? "not_implemented"
              : response.status === 400
                ? "bad_request"
                : "http_error";
      throw new MuxerClientError(kind, serverErr, this.sockPath, response.status);
    }

    if (parsed === null) {
      throw new MuxerClientError(
        "invalid_response",
        `Empty or non-JSON response from ${path}`,
        this.sockPath,
        response.status,
      );
    }
    return parsed as T;
  }
}
