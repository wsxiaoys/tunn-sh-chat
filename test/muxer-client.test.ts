import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MUXER_INPUT_TIMEOUT_MS,
  DEFAULT_MUXER_TIMEOUT_MS,
  expandCursorForward,
  MuxerClient,
  MuxerClientError,
  type MuxerInputRequest,
  type MuxerTab,
  normalizeMuxerKey,
  resolveDaemonSock,
} from "../src/muxer-client.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const dir = cleanupPaths.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupPaths.push(dir);
  return dir;
}

describe("resolveDaemonSock", () => {
  it("applies exact socket discovery precedence", () => {
    expect(
      resolveDaemonSock(
        "/explicit/daemon.sock",
        {
          TUNN_DAEMON_SOCK: "/env/daemon.sock",
          TUNN_STATE: "/state",
          XDG_STATE_HOME: "/xdg",
        },
        "/home/alice",
      ),
    ).toBe("/explicit/daemon.sock");

    expect(
      resolveDaemonSock(
        undefined,
        {
          TUNN_DAEMON_SOCK: "/env/daemon.sock",
          TUNN_STATE: "/state",
          XDG_STATE_HOME: "/xdg",
        },
        "/home/alice",
      ),
    ).toBe("/env/daemon.sock");

    expect(
      resolveDaemonSock(
        undefined,
        {
          TUNN_STATE: "/state",
          XDG_STATE_HOME: "/xdg",
        },
        "/home/alice",
      ),
    ).toBe("/state/daemon.sock");

    expect(
      resolveDaemonSock(
        undefined,
        {
          XDG_STATE_HOME: "/xdg",
        },
        "/home/alice",
      ),
    ).toBe("/xdg/tunn.sh/daemon.sock");

    expect(resolveDaemonSock(undefined, {}, "/home/alice")).toBe(
      "/home/alice/.local/state/tunn.sh/daemon.sock",
    );
  });

  it("handles Windows paths and case-insensitive env variables cleanly", () => {
    expect(
      resolveDaemonSock(undefined, {
        tunn_daemon_sock: "C:\\Users\\alice\\.local\\state\\tunn.sh\\daemon.sock",
      }),
    ).toBe("C:\\Users\\alice\\.local\\state\\tunn.sh\\daemon.sock");

    expect(
      resolveDaemonSock(undefined, {
        TUNN_STATE: "C:\\Users\\alice\\.local\\state\\tunn.sh",
      }),
    ).toBe("C:\\Users\\alice\\.local\\state\\tunn.sh\\daemon.sock");

    expect(
      resolveDaemonSock(undefined, {
        Tunn_State: "C:\\Users\\alice\\AppData\\Local\\tunn.sh\\",
      }),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\tunn.sh\\daemon.sock");

    expect(
      resolveDaemonSock(undefined, {}, "C:\\Users\\alice"),
    ).toBe("C:\\Users\\alice\\.local\\state\\tunn.sh\\daemon.sock");
  });
});

describe("normalizeMuxerKey", () => {
  it("normalizes canonical and alias keys and rejects unknown keys", () => {
    expect(normalizeMuxerKey("enter")).toBe("Enter");
    expect(normalizeMuxerKey("ESC")).toBe("Escape");
    expect(normalizeMuxerKey("c-c")).toBe("Ctrl-C");
    expect(normalizeMuxerKey("ctrl+c")).toBe("Ctrl-C");
    expect(normalizeMuxerKey("ctrl+d")).toBe("Ctrl-D");
    expect(normalizeMuxerKey("ctrl+u")).toBe("Ctrl-U");
    expect(normalizeMuxerKey("ctrl+k")).toBe("Ctrl-K");
    expect(normalizeMuxerKey("Backspace")).toBe("Backspace");
    expect(normalizeMuxerKey("bad-key")).toBeNull();
  });
});

describe("MuxerClient over Unix domain socket", () => {
  it("speaks /ext/app/v1/muxer/tabs, /screen?ansi=1, and /input against a fake Unix HTTP server", async () => {
    const dir = makeTempDir("tunn-chat-muxer-");
    const sockPath = join(dir, "daemon.sock");
    const receivedInputs: Array<{ id: string; body: MuxerInputRequest }> = [];
    const tabs: MuxerTab[] = [
      {
        id: "t15g",
        title: "claude",
        app: "claude",
        workspace: "ws-1",
        workspace_label: "workstation-a",
        cwd: "/tmp/demo",
        cwd_label: "demo",
        active: true,
        status: { state: "working", msg: "Running tests" },
        foreground: { pid: 1234, name: "claude", argv: ["claude"], cwd: "/tmp/demo" },
      },
    ];

    const server = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs });
        }
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs/t15g/screen") {
          const ansi = url.searchParams.get("ansi") === "1";
          return Response.json({
            id: "t15g",
            ansi,
            screen: ansi ? "\x1b[32mhello\x1b[0m" : "hello",
          });
        }
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs/no-screen/screen") {
          return Response.json({ error: "screen capture not supported" }, { status: 501 });
        }
        if (req.method === "POST" && url.pathname === "/ext/app/v1/muxer/tabs/t15g/input") {
          const body = (await req.json()) as MuxerInputRequest;
          receivedInputs.push({ id: "t15g", body });
          return Response.json({ ok: true });
        }
        return Response.json({ error: "tab not found" }, { status: 404 });
      },
    });

    try {
      const client = new MuxerClient({ sockPath });

      const listed = await client.listTabs();
      expect(listed.muxer).toBe("fake-mux");
      expect(listed.tabs).toHaveLength(1);
      expect(listed.tabs[0]?.id).toBe("t15g");
      expect(listed.tabs[0]?.foreground?.argv).toEqual(["claude"]);

      const screenAnsi = await client.getScreen("t15g", { ansi: true });
      expect(screenAnsi).toEqual({
        id: "t15g",
        ansi: true,
        screen: "\x1b[32mhello\x1b[0m",
      });

      const screenPlain = await client.getScreen("t15g", { ansi: false });
      expect(screenPlain).toEqual({
        id: "t15g",
        ansi: false,
        screen: "hello",
      });

      const sendRes = await client.sendInput("t15g", { text: "fix tests", submit: true });
      expect(sendRes).toEqual({ ok: true });
      await client.sendInput("t15g", { interrupt: true });
      expect(receivedInputs).toEqual([
        { id: "t15g", body: { text: "fix tests", submit: true } },
        { id: "t15g", body: { interrupt: true } },
      ]);

      await expect(client.getScreen("missing")).rejects.toMatchObject({
        kind: "not_found",
        status: 404,
      });

      await expect(client.getScreen("no-screen")).rejects.toMatchObject({
        kind: "not_implemented",
        status: 501,
      });
    } finally {
      server.stop(true);
    }
  });

  it("maps HTTP 503 Service Unavailable (tunn-app unregistered/restarting) to offline across muxer endpoints", async () => {
    const dir = makeTempDir("tunn-chat-503-");
    const sockPath = join(dir, "daemon.sock");
    const seenPaths: string[] = [];

    const server = Bun.serve({
      unix: sockPath,
      fetch(req) {
        const url = new URL(req.url);
        seenPaths.push(`${req.method} ${url.pathname}`);
        return Response.json(
          { error: 'extension "app" unavailable', code: "ext_unavailable" },
          { status: 503 },
        );
      },
    });

    try {
      const client = new MuxerClient({ sockPath });
      const calls: Array<Promise<unknown>> = [
        client.listTabs(),
        client.getScreen("t1"),
        client.sendInput("t1", { text: "hi", submit: true }),
        client.createTab({ harness: "claude" }),
        client.closeTab("t1"),
      ];

      for (const promise of calls) {
        let caught: unknown = null;
        try {
          await promise;
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(MuxerClientError);
        const muxErr = caught as MuxerClientError;
        expect(muxErr.kind).toBe("offline");
        expect(muxErr.status).toBe(503);
        expect(muxErr.message).toBe('extension "app" unavailable');
      }

      expect(seenPaths).toEqual([
        "GET /ext/app/v1/muxer/tabs",
        "GET /ext/app/v1/muxer/tabs/t1/screen",
        "POST /ext/app/v1/muxer/tabs/t1/input",
        "POST /ext/app/v1/muxer/tabs",
        "DELETE /ext/app/v1/muxer/tabs/t1",
      ]);
    } finally {
      server.stop(true);
    }
  });

  it("reports offline cleanly when daemon.sock does not exist", async () => {
    const dir = makeTempDir("tunn-chat-offline-");
    const client = new MuxerClient({ sockPath: join(dir, "missing.sock") });

    let caught: unknown = null;
    try {
      await client.listTabs();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MuxerClientError);
    expect((caught as MuxerClientError).kind).toBe("offline");
  });

  it("uses 15s default timeout for sendInput (vs 5s for reads) while respecting explicit overrides", async () => {
    const dir = makeTempDir("tunn-chat-timeout-");
    const sockPath = join(dir, "daemon.sock");
    let delayInputMs = 0;

    const server = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({
            muxer: "fake-mux",
            tabs: [
              {
                id: "t1",
                title: "agy",
                app: "agy",
                workspace: "ws",
                workspace_label: "dev",
                cwd: "/tmp",
                cwd_label: "tmp",
                active: true,
                status: { state: "working", msg: "Old turn reply", prev_msg: true },
              },
            ],
          });
        }
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs/t1/screen") {
          return Response.json({ id: "t1", ansi: true, screen: "ok" });
        }
        if (req.method === "POST" && url.pathname === "/ext/app/v1/muxer/tabs/t1/input") {
          if (delayInputMs > 0) await Bun.sleep(delayInputMs);
          return Response.json({ ok: true });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const recordedTimeouts: number[] = [];
    const origTimeout = AbortSignal.timeout;
    AbortSignal.timeout = ((ms: number) => {
      recordedTimeouts.push(ms);
      return origTimeout.call(AbortSignal, ms);
    }) as typeof AbortSignal.timeout;

    try {
      const defaultClient = new MuxerClient({ sockPath });
      expect(defaultClient.timeoutMs).toBe(DEFAULT_MUXER_TIMEOUT_MS);
      expect(defaultClient.timeoutMs).toBe(5_000);
      expect(defaultClient.inputTimeoutMs).toBe(DEFAULT_MUXER_INPUT_TIMEOUT_MS);
      expect(defaultClient.inputTimeoutMs).toBe(15_000);

      const listed = await defaultClient.listTabs();
      expect(listed.tabs[0]?.status?.prev_msg).toBe(true);
      await defaultClient.getScreen("t1");
      await defaultClient.sendInput("t1", { text: "hello", submit: true });

      expect(recordedTimeouts).toEqual([5_000, 5_000, 15_000]);

      // Explicit timeoutMs override is respected for both reads and sendInput
      const fastClient = new MuxerClient({ sockPath, timeoutMs: 80 });
      expect(fastClient.timeoutMs).toBe(80);
      expect(fastClient.inputTimeoutMs).toBe(80);

      delayInputMs = 250;
      let err: unknown = null;
      try {
        await fastClient.sendInput("t1", { text: "slow", submit: true });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(MuxerClientError);
      expect((err as MuxerClientError).kind).toBe("offline");

      // Explicit inputTimeoutMs overrides only sendInput
      const splitClient = new MuxerClient({ sockPath, timeoutMs: 1_000, inputTimeoutMs: 4_000 });
      expect(splitClient.timeoutMs).toBe(1_000);
      expect(splitClient.inputTimeoutMs).toBe(4_000);
    } finally {
      AbortSignal.timeout = origTimeout;
      server.stop(true);
    }
  });

  it("expands rex CSI cursor-forward escapes in getScreen so agy.typed, agy.pasted, and agy.runs work", async () => {
    // Unit checks on expandCursorForward edge cases & SGR preservation
    expect(expandCursorForward(">\x1b[1CReply...")).toBe("> Reply...");
    expect(expandCursorForward(">\x1b[CReply")).toBe("> Reply");
    expect(expandCursorForward(">\x1b[0CReply")).toBe("> Reply");
    expect(expandCursorForward("a\x1b[9999Cb")).toBe(`a${" ".repeat(512)}b`);
    expect(
      expandCursorForward("\x1b[0m\x1b[38;5;8m? for shortcuts\x1b[4C\x1b[0m\x1b[2mGemini Neon\x1b[0m"),
    ).toBe("\x1b[0m\x1b[38;5;8m? for shortcuts    \x1b[0m\x1b[2mGemini Neon\x1b[0m");

    const rule = "─".repeat(80);
    const idleFooter =
      "\x1b[0m\x1b[38;5;8m? for shortcuts\x1b[45C\x1b[0m\x1b[2mGemini Neon · medium\x1b[0m";
    const typingFooter =
      "\x1b[60C\x1b[0m\x1b[2mGemini Neon · medium\x1b[0m";
    const beforeRaw = [rule, ">", rule, idleFooter].join("\n");
    const typedRaw = [rule, ">\x1b[1CReply...", rule, typingFooter].join("\n");

    const agy = agentOf("agy")!;
    // Without CSI cursor-forward expansion, rex screens break agy.typed, agy.pasted, and agy.runs
    expect(agy.typed!(typedRaw)).toBeNull();
    expect(agy.pasted!(beforeRaw, typedRaw, "Reply...")).toBe(false);
    expect(agy.runs!(beforeRaw, null)).toEqual({});

    const dir = makeTempDir("tunn-chat-rex-csi-");
    const sockPath = join(dir, "daemon.sock");
    let currentRaw = beforeRaw;

    const server = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/ext/app/v1/muxer/tabs/t-rex/screen") {
          return Response.json({ id: "t-rex", ansi: true, screen: currentRaw });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    try {
      const client = new MuxerClient({ sockPath });

      const beforeRes = await client.getScreen("t-rex", { ansi: true });
      expect(agy.typed!(beforeRes.screen)).toBe("");
      expect(agy.runs!(beforeRes.screen, null)).toEqual({
        model: { id: "Gemini Neon", name: "Gemini Neon" },
        effort: "medium",
      });

      currentRaw = typedRaw;
      const typedRes = await client.getScreen("t-rex", { ansi: true });
      expect(agy.typed!(typedRes.screen)).toBe("Reply...");
      expect(agy.pasted!(beforeRes.screen, typedRes.screen, "Reply...")).toBe(true);
      expect(agy.runs!(typedRes.screen, null)).toEqual({
        model: { id: "Gemini Neon", name: "Gemini Neon" },
        effort: "medium",
      });
    } finally {
      server.stop(true);
    }
  });
});
