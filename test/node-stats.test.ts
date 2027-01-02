import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatService } from "../src/chat-service.ts";
import {
  MuxerClient,
  MuxerClientError,
  type MuxerClientLike,
  type MuxerNodeStatus,
  type MuxerTab,
  parseNodeStats,
} from "../src/muxer-client.ts";
import { startServer } from "../src/server.ts";
import type { PanesResponse } from "../src/types.ts";
import { TopbarStats } from "../web/src/App.tsx";
import {
  buildOfflinePanesState,
  formatNodeStat,
  formatNodeStats,
  hasVisibleNodeStats,
  NODE_STAT_WARN_THRESHOLD,
} from "../web/src/desktop-panes.ts";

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

describe("parseNodeStats & MuxerClient.getNodeStatus stats parsing", () => {
  it("parses valid integers, rounds floats, clamps to 100, and normalizes invalid/missing fields to -1", () => {
    expect(parseNodeStats({ cpu: 12, mem: 42, disk: 61 })).toEqual({
      cpu: 12,
      mem: 42,
      disk: 61,
    });
    expect(parseNodeStats({ cpu: 0, mem: 89.6, disk: 105 })).toEqual({
      cpu: 0,
      mem: 90,
      disk: 100,
    });
    expect(parseNodeStats({ cpu: 14, mem: -1, disk: "bad" })).toEqual({
      cpu: 14,
      mem: -1,
      disk: -1,
    });
    expect(parseNodeStats({ cpu: -0.2, mem: Number.NaN, disk: 77.4 })).toEqual({
      cpu: -1,
      mem: -1,
      disk: 77,
    });
    expect(parseNodeStats({ cpu: -1, mem: -1, disk: -1 })).toBeUndefined();
    expect(parseNodeStats({})).toBeUndefined();
    expect(parseNodeStats(null)).toBeUndefined();
    expect(parseNodeStats([10, 20, 30])).toBeUndefined();
  });

  it("parses node + room + stats, partial stats, absent stats, and stats-only /v1/status responses", async () => {
    const dir = makeTempDir("tunn-chat-stats-client-");
    const sockPath = join(dir, "daemon.sock");
    let statusPayload: Record<string, unknown> = {
      running: true,
      node: "tinybox",
      room: "hazy-gecko-59",
      stats: { cpu: 12.4, mem: 42, disk: 91.6 },
    };

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/status") {
          return Response.json(statusPayload);
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    try {
      const client = new MuxerClient({ sockPath });

      // Full payload
      expect(await client.getNodeStatus()).toEqual({
        node: "tinybox",
        room: "hazy-gecko-59",
        stats: { cpu: 12, mem: 42, disk: 92 },
      });

      // Partial/missing fields normalize to -1 while keeping known fields
      statusPayload = {
        node: "tinybox",
        stats: { cpu: 23, disk: null },
      };
      expect(await client.getNodeStatus()).toEqual({
        node: "tinybox",
        stats: { cpu: 23, mem: -1, disk: -1 },
      });

      // All-unknown stats omitted when node is present
      statusPayload = {
        node: "tinybox",
        stats: { cpu: -1, mem: -1, disk: -1 },
      };
      expect(await client.getNodeStatus()).toEqual({
        node: "tinybox",
      });

      // Absent stats omitted
      statusPayload = { node: "tinybox" };
      expect(await client.getNodeStatus()).toEqual({ node: "tinybox" });

      // Stats-only status without node or room still returns non-null
      statusPayload = {
        stats: { cpu: 5, mem: 33, disk: 58 },
      };
      expect(await client.getNodeStatus()).toEqual({
        stats: { cpu: 5, mem: 33, disk: 58 },
      });

      // Empty / all-unknown status returns null
      statusPayload = {
        stats: { cpu: -1, mem: -1, disk: -1 },
      };
      expect(await client.getNodeStatus()).toBeNull();
    } finally {
      fakeDaemon.stop(true);
    }
  });
});

describe("ChatService.listPanes stats propagation, caching TTL, and offline omission", () => {
  it("exposes stats on /api/panes, caches within 10s TTL, refreshes after 10s, and omits when offline", async () => {
    let nowMs = 1_700_000_000_000;
    let statusCalls = 0;
    let online = true;
    let nextStatus: MuxerNodeStatus | null = {
      node: "tinybox",
      stats: { cpu: 12, mem: 42, disk: 61 },
    };

    const tabs: MuxerTab[] = [
      {
        id: "t1",
        title: "codex",
        app: "codex",
        workspace: "ws-1",
        workspace_label: "work",
        cwd: "/tmp/repo",
        cwd_label: "repo",
        active: true,
      },
    ];

    const muxer: MuxerClientLike = {
      sockPath: "/tmp/fake.sock",
      async listTabs() {
        if (!online) {
          throw new MuxerClientError("offline", "daemon offline", "/tmp/fake.sock");
        }
        return { muxer: "hc", tabs };
      },
      async getScreen() {
        return { id: "t1", ansi: false, screen: "" };
      },
      async sendInput() {
        return { ok: true };
      },
      async getNodeStatus() {
        statusCalls += 1;
        return nextStatus;
      },
    };

    const service = new ChatService(muxer, { now: () => new Date(nowMs) });
    const server = startServer({ port: 0, service });

    try {
      // Initial fetch returns stats
      const res1 = await fetch(`${server.url}/api/panes`);
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as PanesResponse;
      expect(body1.sock_connected).toBe(true);
      expect(body1.node).toBe("tinybox");
      expect(body1.stats).toEqual({ cpu: 12, mem: 42, disk: 61 });
      expect(statusCalls).toBe(1);

      // Within 10s TTL (at +9_000ms), cached stats are reused without re-querying /v1/status
      nowMs += 9_000;
      nextStatus = {
        node: "tinybox",
        stats: { cpu: 91, mem: 64, disk: 70 },
      };
      const body2 = await service.listPanes();
      expect(body2.stats).toEqual({ cpu: 12, mem: 42, disk: 61 });
      expect(statusCalls).toBe(1);

      // After 10s TTL (+1_000ms -> total 10_000ms), stats refresh
      nowMs += 1_000;
      const body3 = await service.listPanes();
      expect(body3.stats).toEqual({ cpu: 91, mem: 64, disk: 70 });
      expect(statusCalls).toBe(2);

      // When daemon goes offline, listPanes omits stats and clears cached telemetry
      online = false;
      const offlineBody = await service.listPanes();
      expect(offlineBody.sock_connected).toBe(false);
      expect(offlineBody.stats).toBeUndefined();

      // Immediately after reconnect (even within 10s), fresh stats are fetched
      online = true;
      nowMs += 1_000;
      nextStatus = {
        node: "tinybox",
        stats: { cpu: 8, mem: 35, disk: 62 },
      };
      const reconnected = await service.listPanes();
      expect(reconnected.sock_connected).toBe(true);
      expect(reconnected.stats).toEqual({ cpu: 8, mem: 35, disk: 62 });
      expect(statusCalls).toBe(3);

      // Stats-only status (without node) still propagates stats
      nowMs += 10_000;
      nextStatus = { stats: { cpu: 19, mem: -1, disk: 55 } };
      const statsOnly = await service.listPanes();
      expect(statsOnly.node).toBeUndefined();
      expect(statsOnly.stats).toEqual({ cpu: 19, mem: -1, disk: 55 });
    } finally {
      server.stop();
    }
  });
});

describe("buildOfflinePanesState & node stats formatting helpers", () => {
  it("clears stale stats when transitioning to offline state", () => {
    const prev: PanesResponse = {
      sock_connected: true,
      muxer: "hc",
      node: "tinybox",
      stats: { cpu: 44, mem: 78, disk: 91 },
      panes: [],
    };
    const offline = buildOfflinePanesState(prev, "Connection lost");
    expect(offline.sock_connected).toBe(false);
    expect(offline.node).toBe("tinybox");
    expect(offline.stats).toBeUndefined();
    expect("stats" in offline).toBe(false);
    expect(offline.error).toBe("Connection lost");
  });

  it("formats known values, unknown values as em-dash, and warns strictly at >= 90%", () => {
    expect(NODE_STAT_WARN_THRESHOLD).toBe(90);

    expect(formatNodeStat("cpu", 0)).toEqual({
      key: "cpu",
      label: "cpu",
      valueText: "0%",
      known: true,
      warn: false,
    });
    expect(formatNodeStat("mem", 89)).toEqual({
      key: "mem",
      label: "mem",
      valueText: "89%",
      known: true,
      warn: false,
    });
    expect(formatNodeStat("mem", 90)).toEqual({
      key: "mem",
      label: "mem",
      valueText: "90%",
      known: true,
      warn: true,
    });
    expect(formatNodeStat("disk", 100)).toEqual({
      key: "disk",
      label: "disk",
      valueText: "100%",
      known: true,
      warn: true,
    });
    expect(formatNodeStat("cpu", -1)).toEqual({
      key: "cpu",
      label: "cpu",
      valueText: "—",
      known: false,
      warn: false,
    });
    expect(formatNodeStat("disk", undefined)).toEqual({
      key: "disk",
      label: "disk",
      valueText: "—",
      known: false,
      warn: false,
    });
    expect(formatNodeStat("mem", Number.NaN)).toEqual({
      key: "mem",
      label: "mem",
      valueText: "—",
      known: false,
      warn: false,
    });

    expect(hasVisibleNodeStats(null)).toBe(false);
    expect(hasVisibleNodeStats({ cpu: -1, mem: -1, disk: -1 })).toBe(false);
    expect(formatNodeStats({ cpu: -1, mem: -1, disk: -1 })).toBeNull();
    expect(formatNodeStats({ cpu: 12, mem: -1, disk: 92 })).toEqual([
      { key: "cpu", label: "cpu", valueText: "12%", known: true, warn: false },
      { key: "mem", label: "mem", valueText: "—", known: false, warn: false },
      { key: "disk", label: "disk", valueText: "92%", known: true, warn: true },
    ]);
  });

  it("renders TopbarStats with tabular inline classes for normal, unknown, and warning metrics", () => {
    expect(renderToStaticMarkup(React.createElement(TopbarStats, { stats: null }))).toBe("");
    expect(
      renderToStaticMarkup(
        React.createElement(TopbarStats, { stats: { cpu: -1, mem: -1, disk: -1 } }),
      ),
    ).toBe("");

    const html = renderToStaticMarkup(
      React.createElement(TopbarStats, {
        stats: { cpu: 12, mem: -1, disk: 92 },
        node: "tinybox",
      }),
    );
    expect(html).toContain('class="topbar-stats"');
    expect(html).toContain("tinybox · cpu 12% · mem — · disk 92%");
    expect(html).toContain('<span class="topbar-stat-label">cpu </span><span class="topbar-stat-value">12%</span>');
    expect(html).toContain('<span class="topbar-stat-label">mem </span><span class="topbar-stat-value is-unknown">—</span>');
    expect(html).toContain('<span class="topbar-stat-label">disk </span><span class="topbar-stat-value is-warn">92%</span>');
  });
});
