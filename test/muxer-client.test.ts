import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MuxerClient,
  MuxerClientError,
  type MuxerInputRequest,
  type MuxerTab,
  normalizeMuxerKey,
  resolveDaemonSock,
} from "../src/muxer-client.ts";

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
});

describe("normalizeMuxerKey", () => {
  it("normalizes canonical and alias keys and rejects unknown keys", () => {
    expect(normalizeMuxerKey("enter")).toBe("Enter");
    expect(normalizeMuxerKey("ESC")).toBe("Escape");
    expect(normalizeMuxerKey("c-c")).toBe("Ctrl-C");
    expect(normalizeMuxerKey("Backspace")).toBe("Backspace");
    expect(normalizeMuxerKey("bad-key")).toBeNull();
  });
});

describe("MuxerClient over Unix domain socket", () => {
  it("speaks /v1/muxer/tabs, /screen?ansi=1, and /input against a fake Unix HTTP server", async () => {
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
        if (req.method === "GET" && url.pathname === "/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs });
        }
        if (req.method === "GET" && url.pathname === "/v1/muxer/tabs/t15g/screen") {
          const ansi = url.searchParams.get("ansi") === "1";
          return Response.json({
            id: "t15g",
            ansi,
            screen: ansi ? "\x1b[32mhello\x1b[0m" : "hello",
          });
        }
        if (req.method === "GET" && url.pathname === "/v1/muxer/tabs/no-screen/screen") {
          return Response.json({ error: "screen capture not supported" }, { status: 501 });
        }
        if (req.method === "POST" && url.pathname === "/v1/muxer/tabs/t15g/input") {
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
});
