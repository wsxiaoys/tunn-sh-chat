import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatService } from "../src/chat-service.ts";
import {
  type MuxerClientLike,
  MuxerClientError,
  resolveDaemonSock,
} from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import {
  CHAT_SERVICE_NAME,
  removeChatStateFileIfOwned,
  resolveChatStateFile,
  writeChatStateFile,
} from "../src/state-file.ts";
import type { ChatStateRecord, HealthResponse, QuickHealthResponse } from "../src/types.ts";

const cleanupDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function setTempEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf8");
      if (content.trim().length > 0) return content;
    }
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    for (const sub of [dir, join(dir, "readonly")]) {
      try {
        chmodSync(sub, 0o700);
      } catch {
        // ignore if already removed or inaccessible
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("state-file helpers", () => {
  it("resolves chat.json co-located with daemon.sock across all env precedence paths", () => {
    expect(resolveChatStateFile(resolveDaemonSock("/explicit/dir/daemon.sock", {}, "/home/u"))).toBe(
      "/explicit/dir/chat.json",
    );
    expect(
      resolveChatStateFile(resolveDaemonSock(undefined, { TUNN_DAEMON_SOCK: "/env/daemon.sock" }, "/home/u")),
    ).toBe("/env/chat.json");
    expect(
      resolveChatStateFile(resolveDaemonSock(undefined, { TUNN_STATE: "/var/tunn-state" }, "/home/u")),
    ).toBe("/var/tunn-state/chat.json");
    expect(
      resolveChatStateFile(resolveDaemonSock(undefined, { XDG_STATE_HOME: "/xdg-state" }, "/home/u")),
    ).toBe("/xdg-state/tunn.sh/chat.json");
    expect(resolveChatStateFile(resolveDaemonSock(undefined, {}, "/home/u"))).toBe(
      "/home/u/.local/state/tunn.sh/chat.json",
    );
  });

  it("writes chat.json atomically with 0o600 permissions and no leftover temp files", () => {
    const dir = makeTempDir("tunn-chat-state-unit-");
    const nestedDir = join(dir, "nested", "state");
    const stateFile = join(nestedDir, "chat.json");

    const record: ChatStateRecord = {
      service: CHAT_SERVICE_NAME,
      pid: 42424,
      port: 7318,
      host: "127.0.0.1",
      started_at: "2027-01-01T08:00:00.000Z",
    };

    writeChatStateFile(stateFile, record);

    expect(existsSync(stateFile)).toBe(true);
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual(record);
    expect(readdirSync(nestedDir)).toEqual(["chat.json"]);
    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
      expect(statSync(nestedDir).mode & 0o777).toBe(0o700);
    }

    // Overwrites stale file cleanly
    const updated: ChatStateRecord = { ...record, pid: 55555, port: 8888 };
    writeChatStateFile(stateFile, updated);
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual(updated);
    expect(readdirSync(nestedDir)).toEqual(["chat.json"]);
  });

  it("removes chat.json only when pid and port both match and ignores invalid/missing files", () => {
    const dir = makeTempDir("tunn-chat-state-rm-");
    const stateFile = join(dir, "chat.json");

    // Missing file -> false without error
    expect(removeChatStateFileIfOwned(stateFile, { pid: 100, port: 7000 })).toBe(false);

    // Malformed JSON -> preserved
    writeFileSync(stateFile, "{not-valid-json", "utf8");
    expect(removeChatStateFileIfOwned(stateFile, { pid: 100, port: 7000 })).toBe(false);
    expect(existsSync(stateFile)).toBe(true);

    // Non-object JSON -> preserved
    writeFileSync(stateFile, "null", "utf8");
    expect(removeChatStateFileIfOwned(stateFile, { pid: 100, port: 7000 })).toBe(false);
    expect(existsSync(stateFile)).toBe(true);

    // Different pid -> preserved
    writeChatStateFile(stateFile, {
      service: CHAT_SERVICE_NAME,
      pid: 200,
      port: 7000,
      host: "127.0.0.1",
      started_at: "2027-01-01T08:00:00.000Z",
    });
    expect(removeChatStateFileIfOwned(stateFile, { pid: 100, port: 7000 })).toBe(false);
    expect(existsSync(stateFile)).toBe(true);

    // Same pid, different port -> preserved
    expect(removeChatStateFileIfOwned(stateFile, { pid: 200, port: 7001 })).toBe(false);
    expect(existsSync(stateFile)).toBe(true);

    // Matching pid + port -> removed
    expect(removeChatStateFileIfOwned(stateFile, { pid: 200, port: 7000 })).toBe(true);
    expect(existsSync(stateFile)).toBe(false);
  });
});

describe("startServer stateFile lifecycle", () => {
  it("defaults stateFile to null so tests never create chat.json unless explicitly passed", () => {
    const dir = makeTempDir("tunn-chat-state-default-");
    setTempEnv("TUNN_STATE", dir);
    const sockPath = join(dir, "daemon.sock");
    const srv = startServer({ port: 0, sockPath });
    try {
      expect(existsSync(join(dir, "chat.json"))).toBe(false);
    } finally {
      srv.stop();
    }
  });

  it("writes real bound port on start, removes on stop, is idempotent, and leaks no exit listeners", () => {
    const dir = makeTempDir("tunn-chat-state-srv-");
    const stateFile = join(dir, "state", "chat.json");
    const beforeListeners = process.listenerCount("exit");

    const srv = startServer({
      host: "127.0.0.1",
      port: 0,
      sockPath: join(dir, "daemon.sock"),
      stateFile,
    });

    try {
      expect(srv.port).toBeGreaterThan(0);
      expect(existsSync(stateFile)).toBe(true);
      expect(readdirSync(join(dir, "state"))).toEqual(["chat.json"]);
      if (process.platform !== "win32") {
        expect(statSync(stateFile).mode & 0o777).toBe(0o600);
      }

      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as ChatStateRecord;
      expect(parsed.service).toBe("tunn-sh-chat");
      expect(parsed.pid).toBe(process.pid);
      expect(parsed.port).toBe(srv.port);
      expect(parsed.host).toBe("127.0.0.1");
      expect(Number.isNaN(Date.parse(parsed.started_at))).toBe(false);
      expect(parsed.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    } finally {
      srv.stop();
    }

    expect(existsSync(stateFile)).toBe(false);
    expect(process.listenerCount("exit")).toBe(beforeListeners);

    // Calling stop() again is an idempotent no-op and does not touch a file written later
    const replacement: ChatStateRecord = {
      service: CHAT_SERVICE_NAME,
      pid: process.pid,
      port: srv.port,
      host: "127.0.0.1",
      started_at: new Date().toISOString(),
    };
    writeChatStateFile(stateFile, replacement);
    srv.stop();
    expect(existsSync(stateFile)).toBe(true);
  });

  it("preserves stateFile on stop() if overwritten by another pid or port", () => {
    const dir = makeTempDir("tunn-chat-state-guard-");
    const stateFileA = join(dir, "chat-a.json");
    const stateFileB = join(dir, "chat-b.json");

    const srvA = startServer({ port: 0, sockPath: join(dir, "a.sock"), stateFile: stateFileA });
    const otherPidRecord: ChatStateRecord = {
      service: CHAT_SERVICE_NAME,
      pid: process.pid + 1000,
      port: srvA.port,
      host: "127.0.0.1",
      started_at: "2027-01-01T09:00:00.000Z",
    };
    writeChatStateFile(stateFileA, otherPidRecord);
    srvA.stop();
    expect(existsSync(stateFileA)).toBe(true);
    expect(JSON.parse(readFileSync(stateFileA, "utf8"))).toEqual(otherPidRecord);

    const srvB = startServer({ port: 0, sockPath: join(dir, "b.sock"), stateFile: stateFileB });
    const otherPortRecord: ChatStateRecord = {
      service: CHAT_SERVICE_NAME,
      pid: process.pid,
      port: srvB.port + 1,
      host: "127.0.0.1",
      started_at: "2027-01-01T09:00:01.000Z",
    };
    writeChatStateFile(stateFileB, otherPortRecord);
    srvB.stop();
    expect(existsSync(stateFileB)).toBe(true);
    expect(JSON.parse(readFileSync(stateFileB, "utf8"))).toEqual(otherPortRecord);
  });

  it("logs a warning to stderr without crashing when stateFile cannot be written", async () => {
    const dir = makeTempDir("tunn-chat-state-fail-");
    const roDir = join(dir, "readonly");
    mkdirSync(roDir, { mode: 0o500 });
    const blockerFile = join(dir, "not-a-dir");
    writeFileSync(blockerFile, "occupied", "utf8");
    const unwritableStateFile =
      process.getuid?.() === 0 ? join(blockerFile, "chat.json") : join(roDir, "chat.json");

    const warnings: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    let srv: ReturnType<typeof startServer> | null = null;
    try {
      srv = startServer({
        port: 0,
        sockPath: join(dir, "daemon.sock"),
        stateFile: unwritableStateFile,
      });
      expect(warnings.some((line) => line.includes("failed to write state file"))).toBe(true);

      const res = await fetch(`${srv.url}/api/health?quick=1`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as QuickHealthResponse;
      expect(body.ok).toBe(true);
      expect(body.service).toBe("tunn-sh-chat");
    } finally {
      console.error = origError;
      srv?.stop();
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

      // Method check still applies to quick probe
      const badMethod = await fetch(`${srv.url}/api/health?quick=1`, { method: "POST" });
      expect(badMethod.status).toBe(405);
      expect(badMethod.headers.get("allow")).toBe("GET");
      expect(listTabsCalls).toBe(0);

      // Full /api/health calls muxer.listTabs() and includes existing fields + service + pid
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

      // Non-truthy quick values still execute full health check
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

describe("CLI chat.json discovery lifecycle", () => {
  const cliPath = join(import.meta.dir, "..", "src", "cli.ts");

  it("writes chat.json beside --sock on startup, serves quick health, and removes chat.json on SIGTERM", async () => {
    const dir = makeTempDir("tunn-chat-cli-term-");
    const sockPath = join(dir, "state", "daemon.sock");
    const stateFile = join(dir, "state", "chat.json");

    const proc = Bun.spawn([process.execPath, "run", cliPath, "--port", "0", "--sock", sockPath], {
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const raw = await waitForFile(stateFile);
      const record = JSON.parse(raw) as ChatStateRecord;
      expect(record.service).toBe("tunn-sh-chat");
      expect(record.pid).toBe(proc.pid);
      expect(record.port).toBeGreaterThan(0);
      expect(record.host).toBe("127.0.0.1");
      if (process.platform !== "win32") {
        expect(statSync(stateFile).mode & 0o777).toBe(0o600);
      }

      const healthRes = await fetch(`http://${record.host}:${record.port}/api/health?quick=1`);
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
      expect(existsSync(stateFile)).toBe(false);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
  });

  it("follows TUNN_STATE and preserves chat.json on SIGINT if replaced by a newer instance", async () => {
    const dir = makeTempDir("tunn-chat-cli-int-");
    const stateDir = join(dir, "env-state");
    const stateFile = join(stateDir, "chat.json");

    const proc = Bun.spawn([process.execPath, "run", cliPath, "--port", "0"], {
      env: {
        ...process.env,
        TUNN_STATE: stateDir,
        TUNN_DAEMON_SOCK: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const raw = await waitForFile(stateFile);
      const record = JSON.parse(raw) as ChatStateRecord;
      expect(record.pid).toBe(proc.pid);
      expect(record.port).toBeGreaterThan(0);

      // Simulate a newer instance taking over chat.json
      const newer: ChatStateRecord = {
        service: CHAT_SERVICE_NAME,
        pid: proc.pid + 50000,
        port: record.port + 1,
        host: "127.0.0.1",
        started_at: "2027-01-01T10:00:00.000Z",
      };
      writeChatStateFile(stateFile, newer);

      proc.kill("SIGINT");
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(existsSync(stateFile)).toBe(true);
      expect(JSON.parse(readFileSync(stateFile, "utf8"))).toEqual(newer);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
  });

  it("cleans up chat.json on normal SIGINT and via process exit fallback when stop() is not called", async () => {
    const dir = makeTempDir("tunn-chat-cli-exit-");
    const stateDir = join(dir, "sigint-state");
    const stateFile = join(stateDir, "chat.json");

    const proc = Bun.spawn([process.execPath, "run", cliPath, "--port", "0"], {
      env: {
        ...process.env,
        TUNN_STATE: stateDir,
        TUNN_DAEMON_SOCK: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      await waitForFile(stateFile);
      proc.kill("SIGINT");
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);
      expect(existsSync(stateFile)).toBe(false);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }

    // Verify process.once("exit") fallback removes stateFile if process exits without calling stop()
    const fallbackStateFile = join(dir, "exit-fallback", "chat.json");
    const serverPath = join(import.meta.dir, "..", "src", "server.ts");
    const exitProc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { startServer } from ${JSON.stringify(serverPath)};
         import { existsSync } from "node:fs";
         const srv = startServer({ port: 0, stateFile: ${JSON.stringify(fallbackStateFile)} });
         if (!existsSync(${JSON.stringify(fallbackStateFile)})) process.exit(2);
         process.exit(0);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const fallbackCode = await exitProc.exited;
    expect(fallbackCode).toBe(0);
    expect(existsSync(fallbackStateFile)).toBe(false);
  });
});
