import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatService } from "../src/chat-service.ts";
import { startExtRegistration } from "../src/ext-register.ts";
import { type MuxerClientLike, MuxerClientError } from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import type { HealthResponse, QuickHealthResponse } from "../src/types.ts";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface RecordedExtRequest {
  method: string | undefined;
  url: string | undefined;
  contentType: string | undefined;
  upgrade: string | undefined;
  body: unknown;
}

interface MockExtHost {
  readonly requests: RecordedExtRequest[];
  readonly activeCount: () => number;
  readonly closeCount: () => number;
  sendKeepaliveAll(): void;
  dropAllConnections(): void;
  close(): Promise<void>;
}

async function startMockExtHost(
  sockPath: string,
  opts: {
    rejectFirst?: number;
    rejectStatus?: number;
    muxerStatus?: number;
  } = {},
): Promise<MockExtHost> {
  const requests: RecordedExtRequest[] = [];
  const activeResponses = new Set<http.ServerResponse>();
  let closedConns = 0;
  let remainingRejects = opts.rejectFirst ?? 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/v1/ext" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = raw;
        }
        requests.push({
          method: req.method,
          url: req.url,
          contentType: req.headers["content-type"],
          upgrade: req.headers["upgrade"],
          body: parsed,
        });

        if (remainingRejects > 0) {
          remainingRejects--;
          const status = opts.rejectStatus ?? 503;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "host busy" }));
          return;
        }

        // Mirror tunn pkg/ext/host.go handleRegisterHTTP: flush 200 SSE headers with no initial body bytes.
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders();
        activeResponses.add(res);

        res.on("close", () => {
          if (activeResponses.delete(res)) {
            closedConns++;
          }
        });
      });
      return;
    }

    if (req.url === "/ext/app/v1/muxer/tabs" && req.method === "GET") {
      if (opts.muxerStatus === 503) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: 'extension "app" unavailable',
            code: "ext_unavailable",
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ muxer: "tmux", tabs: [] }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    requests,
    activeCount: () => activeResponses.size,
    closeCount: () => closedConns,
    sendKeepaliveAll() {
      for (const res of activeResponses) {
        res.write(": keepalive\n\n");
      }
    },
    dropAllConnections() {
      for (const res of [...activeResponses]) {
        res.end();
      }
    },
    async close() {
      for (const res of [...activeResponses]) {
        res.destroy();
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(sockPath, { force: true });
    },
  };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("POST /v1/ext held HTTP registration", () => {
  it("registers liveness + bound port via plain HTTP POST /v1/ext (no Upgrade), consumes SSE keepalives, and closes cleanly on stop()", async () => {
    const dir = makeTempDir("tunn-chat-ext-");
    const sockPath = join(dir, "daemon.sock");
    const host = await startMockExtHost(sockPath);

    let connectedCount = 0;
    const reg = startExtRegistration({
      sockPath,
      port: 7318,
      initialBackoffMs: 20,
      maxBackoffMs: 80,
      onConnected: () => {
        connectedCount++;
      },
    });

    try {
      await waitUntil(() => connectedCount === 1 && host.activeCount() === 1, 3_000, "initial registration");

      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]).toEqual({
        method: "POST",
        url: "/v1/ext",
        contentType: "application/json",
        upgrade: undefined,
        body: { name: "chat", protocol: 1, meta: { port: 7318 } },
      });

      // Keepalive comments keep the stream alive without triggering reconnects.
      host.sendKeepaliveAll();
      await Bun.sleep(40);
      expect(host.activeCount()).toBe(1);
      expect(connectedCount).toBe(1);

      // Clean shutdown immediately closes the held HTTP connection so tunn deregisters chat.
      reg.stop();
      await reg.done;
      await waitUntil(() => host.activeCount() === 0 && host.closeCount() === 1, 2_000, "deregistration on stop");

      // Idempotent stop()
      reg.stop();
      expect(host.requests).toHaveLength(1);
    } finally {
      reg.stop();
      await reg.done;
      await host.close();
    }
  });

  it("retries with backoff while daemon.sock is absent or returning 503, then reconnects after daemon restart", async () => {
    const dir = makeTempDir("tunn-chat-ext-reconn-");
    const sockPath = join(dir, "daemon.sock");

    let connectedCount = 0;
    let disconnectedCount = 0;
    const reg = startExtRegistration({
      sockPath,
      port: 7444,
      initialBackoffMs: 20,
      maxBackoffMs: 60,
      resetBackoffAfterMs: 20,
      onConnected: () => {
        connectedCount++;
      },
      onDisconnected: () => {
        disconnectedCount++;
      },
    });

    let host1: MockExtHost | null = null;
    let host2: MockExtHost | null = null;
    try {
      // Wait for at least one failed attempt while daemon.sock does not exist yet.
      await waitUntil(() => disconnectedCount >= 1, 3_000, "initial offline retry");
      expect(connectedCount).toBe(0);

      // Start daemon #1 that rejects the first registration with 503, then accepts.
      host1 = await startMockExtHost(sockPath, { rejectFirst: 1, rejectStatus: 503 });
      await waitUntil(() => connectedCount === 1 && host1!.activeCount() === 1, 3_000, "connect after startup + 503 retry");
      expect(host1.requests).toHaveLength(2);
      expect(host1.requests[1]?.body).toEqual({
        name: "chat",
        protocol: 1,
        meta: { port: 7444 },
      });

      // Hold long enough to reset backoff, then simulate daemon restart (close host1, bind host2).
      await Bun.sleep(30);
      await host1.close();
      host1 = null;

      await waitUntil(() => disconnectedCount >= 2, 3_000, "disconnect observed on daemon shutdown");

      host2 = await startMockExtHost(sockPath);
      await waitUntil(() => connectedCount === 2 && host2!.activeCount() === 1, 3_000, "reconnect to restarted daemon");
      expect(host2.requests).toHaveLength(1);
      expect(host2.requests[0]?.body).toEqual({
        name: "chat",
        protocol: 1,
        meta: { port: 7444 },
      });
    } finally {
      reg.stop();
      await reg.done;
      if (host1) await host1.close();
      if (host2) await host2.close();
    }
  });
});

describe("startServer ext registration lifecycle", () => {
  it("defaults registerExt to false so unit tests do not touch daemon.sock unless opted in, and never creates chat.json", async () => {
    const dir = makeTempDir("tunn-chat-srv-default-");
    const sockPath = join(dir, "daemon.sock");
    const host = await startMockExtHost(sockPath);

    const srv = startServer({ port: 0, sockPath });
    try {
      await Bun.sleep(40);
      expect(host.requests).toHaveLength(0);
      expect(existsSync(join(dir, "chat.json"))).toBe(false);
    } finally {
      srv.stop();
      await host.close();
    }
  });

  it("registers the real bound ephemeral port when registerExt is enabled and deregisters on stop()", async () => {
    const dir = makeTempDir("tunn-chat-srv-reg-");
    const sockPath = join(dir, "daemon.sock");
    const host = await startMockExtHost(sockPath);

    const srv = startServer({
      host: "127.0.0.1",
      port: 0,
      sockPath,
      registerExt: { initialBackoffMs: 20, maxBackoffMs: 60 },
    });

    try {
      await waitUntil(() => host.activeCount() === 1, 3_000, "server ext registration");
      expect(srv.port).toBeGreaterThan(0);
      expect(existsSync(join(dir, "chat.json"))).toBe(false);
      expect(host.requests).toHaveLength(1);
      expect(host.requests[0]).toEqual({
        method: "POST",
        url: "/v1/ext",
        contentType: "application/json",
        upgrade: undefined,
        body: { name: "chat", protocol: 1, meta: { port: srv.port } },
      });
    } finally {
      srv.stop();
    }

    await waitUntil(() => host.activeCount() === 0 && host.closeCount() === 1, 2_000, "server ext deregistration");
    await host.close();
  });

  it("surfaces 503 from /ext/app/v1/muxer/* as offline in /api/health, /api/panes, and pane endpoints", async () => {
    const dir = makeTempDir("tunn-chat-srv-503-");
    const sockPath = join(dir, "daemon.sock");
    const host = await startMockExtHost(sockPath, { muxerStatus: 503 });

    const srv = startServer({ port: 0, sockPath });
    try {
      const healthRes = await fetch(`${srv.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as HealthResponse;
      expect(health.sock_connected).toBe(false);
      expect(health.error).toBe('extension "app" unavailable');

      const panesRes = await fetch(`${srv.url}/api/panes`);
      expect(panesRes.status).toBe(200);
      const panes = (await panesRes.json()) as {
        sock_connected: boolean;
        panes: unknown[];
        error?: string;
      };
      expect(panes.sock_connected).toBe(false);
      expect(panes.panes).toEqual([]);
      expect(panes.error).toBe('extension "app" unavailable');

      const chatRes = await fetch(`${srv.url}/api/panes/t1/chat`);
      expect(chatRes.status).toBe(503);
    } finally {
      srv.stop();
      await host.close();
    }
  });
});

describe("GET /api/health and quick probe", () => {
  it("answers /api/health?quick=1 and ?quick=true immediately with zero muxer.listTabs() calls", async () => {
    const sockPath = "/tmp/fake-nonrecursive-daemon.sock";
    let listTabsCalls = 0;
    const mockMuxer: MuxerClientLike = {
      sockPath,
      async listTabs() {
        listTabsCalls++;
        return { muxer: "tmux", tabs: [] };
      },
      async getScreen() {
        throw new Error("unexpected getScreen");
      },
      async sendInput() {
        throw new Error("unexpected sendInput");
      },
    };

    const service = new ChatService(mockMuxer);
    const srv = startServer({ port: 0, service });

    try {
      for (const query of ["?quick=1", "?quick=true"]) {
        const res = await fetch(`${srv.url}/api/health${query}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as QuickHealthResponse & Record<string, unknown>;
        expect(body).toEqual({
          ok: true,
          service: "tunn-sh-chat",
          pid: process.pid,
          sock_path: sockPath,
        });
        expect("sock_connected" in body).toBe(false);
        expect("muxer" in body).toBe(false);
      }
      expect(listTabsCalls).toBe(0);

      const badMethod = await fetch(`${srv.url}/api/health?quick=1`, { method: "POST" });
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toBe("GET");
      expect(listTabsCalls).toBe(0);

      const fullRes = await fetch(`${srv.url}/api/health`);
      expect(fullRes.status).toBe(200);
      const full = (await fullRes.json()) as HealthResponse;
      expect(full).toEqual({
        ok: true,
        service: "tunn-sh-chat",
        pid: process.pid,
        sock_connected: true,
        muxer: "tmux",
        sock_path: sockPath,
      });
      expect(listTabsCalls).toBe(1);

      const quickZeroRes = await fetch(`${srv.url}/api/health?quick=0`);
      expect(quickZeroRes.status).toBe(200);
      const quickZero = (await quickZeroRes.json()) as HealthResponse;
      expect(quickZero.sock_connected).toBe(true);
      expect(listTabsCalls).toBe(2);
    } finally {
      srv.stop();
    }
  });

  it("includes service and pid in full /api/health when daemon.sock is offline, while quick probe still succeeds without touching muxer", async () => {
    const sockPath = "/tmp/offline-daemon.sock";
    let listTabsCalls = 0;
    const offlineMuxer: MuxerClientLike = {
      sockPath,
      async listTabs() {
        listTabsCalls++;
        throw new MuxerClientError("offline", "socket unreachable", sockPath);
      },
      async getScreen() {
        throw new Error("unexpected");
      },
      async sendInput() {
        throw new Error("unexpected");
      },
    };

    const srv = startServer({ port: 0, muxer: offlineMuxer });
    try {
      const quickRes = await fetch(`${srv.url}/api/health?quick=1`);
      expect(quickRes.status).toBe(200);
      expect((await quickRes.json()) as QuickHealthResponse).toEqual({
        ok: true,
        service: "tunn-sh-chat",
        pid: process.pid,
        sock_path: sockPath,
      });
      expect(listTabsCalls).toBe(0);

      const fullRes = await fetch(`${srv.url}/api/health`);
      expect(fullRes.status).toBe(200);
      expect((await fullRes.json()) as HealthResponse).toEqual({
        ok: true,
        service: "tunn-sh-chat",
        pid: process.pid,
        sock_connected: false,
        muxer: "",
        sock_path: sockPath,
        error: "socket unreachable",
      });
      expect(listTabsCalls).toBe(1);
    } finally {
      srv.stop();
    }
  });
});

describe("CLI POST /v1/ext registration lifecycle", () => {
  const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

  it("registers bound port via POST /v1/ext on startup without writing chat.json, serves quick health, and deregisters cleanly on SIGTERM", async () => {
    const dir = makeTempDir("tunn-chat-cli-ext-");
    const sockPath = join(dir, "daemon.sock");
    const host = await startMockExtHost(sockPath);

    const proc = Bun.spawn([process.execPath, "run", cliPath, "--port", "0", "--sock", sockPath], {
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      await waitUntil(() => host.activeCount() === 1, 5_000, "CLI POST /v1/ext registration");
      expect(existsSync(join(dir, "chat.json"))).toBe(false);

      const regReq = host.requests[0]!;
      expect(regReq.method).toBe("POST");
      expect(regReq.url).toBe("/v1/ext");
      expect(regReq.upgrade).toBeUndefined();
      const body = regReq.body as { name: string; protocol: number; meta: { port: number } };
      expect(body.name).toBe("chat");
      expect(body.protocol).toBe(1);
      expect(body.meta.port).toBeGreaterThan(0);

      const healthRes = await fetch(`http://127.0.0.1:${body.meta.port}/api/health?quick=1`);
      expect(healthRes.status).toBe(200);
      expect((await healthRes.json()) as QuickHealthResponse).toEqual({
        ok: true,
        service: "tunn-sh-chat",
        pid: proc.pid,
        sock_path: sockPath,
      });

      proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      await waitUntil(() => host.activeCount() === 0 && host.closeCount() === 1, 3_000, "CLI deregistration on SIGTERM");
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
      await host.close();
    }
  });
});
