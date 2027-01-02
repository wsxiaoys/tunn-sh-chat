import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatEntry } from "../src/types.ts";
import { Composer } from "../web/src/Composer.tsx";
import {
  createPendingMessage,
  markPendingFailed,
  markPendingQueued,
  type PendingMessage,
} from "../web/src/pending-messages.ts";
import { buildQueueStripModel } from "../web/src/queue-strip.ts";
import { TimelineList } from "../web/src/Timeline.tsx";

function baseComposerProps(
  overrides: Partial<React.ComponentProps<typeof Composer>> = {},
): React.ComponentProps<typeof Composer> {
  return {
    paneId: "pane-1",
    draft: "",
    status: "working",
    sending: false,
    actionBusy: false,
    sendError: null,
    onChangeDraft: () => {},
    onSend: () => {},
    onInterrupt: () => {},
    ...overrides,
  };
}

function makeQueuedLocal(
  id: string,
  text: string,
  state: PendingMessage["state"],
  error?: string,
): PendingMessage {
  const base = createPendingMessage("pane-1", text, [], 1_000, id, "queue");
  if (state === "sending") return base;
  if (state === "queued") return markPendingQueued([base], id, 1_100, "queue")[0]!;
  return markPendingFailed([base], id, error ?? "Failed to send")[0]!;
}

describe("buildQueueStripModel", () => {
  it("hides strip when server and local queues are empty", () => {
    const model = buildQueueStripModel({
      serverQueue: [],
      serverQueuedCount: 0,
      localQueued: [],
    });
    expect(model.visible).toBe(false);
    expect(model.compact).toBe(false);
    expect(model.totalQueuedCount).toBe(0);
    expect(model.visibleRows).toEqual([]);
  });

  it("renders compact count-only fallback when only serverQueuedCount > 0", () => {
    const one = buildQueueStripModel({ serverQueue: [], serverQueuedCount: 1, localQueued: [] });
    expect(one.visible).toBe(true);
    expect(one.compact).toBe(true);
    expect(one.title).toBe("1 message queued");
    expect(one.unknownCount).toBe(1);
    expect(one.hiddenQueuedCount).toBe(0);

    const three = buildQueueStripModel({ serverQueue: [], serverQueuedCount: 3, localQueued: [] });
    expect(three.compact).toBe(true);
    expect(three.title).toBe("3 messages queued");
    expect(three.unknownCount).toBe(3);
  });

  it("deduplicates exact normalized and terminal-truncated server items while preferring fuller local text", () => {
    const local1 = makeQueuedLocal("p1", "Check unit tests", "queued");
    const local2 = makeQueuedLocal(
      "p2",
      "Also verify mobile embed viewport width and composer height",
      "queued",
    );
    const local3 = makeQueuedLocal("p3", "Run final compile check", "queued");

    const model = buildQueueStripModel({
      serverQueue: [
        "Check   unit tests",
        "Also verify mobile embed…",
        "Run final compile...",
      ],
      serverQueuedCount: 3,
      localQueued: [local1, local2, local3],
    });

    expect(model.visible).toBe(true);
    expect(model.compact).toBe(false);
    expect(model.title).toBe("Queued (3)");
    expect(model.totalQueuedCount).toBe(3);
    expect(model.unknownCount).toBe(0);
    expect(model.queuedRows.map((r) => r.text)).toEqual([
      "Check unit tests",
      "Also verify mobile embed viewport width and composer height",
      "Run final compile check",
    ]);
    expect(model.queuedRows.map((r) => r.key)).toEqual(["local:p1", "local:p2", "local:p3"]);
  });

  it("prefers exact matches over truncated prefix matches when items share a prefix", () => {
    const shortMsg = makeQueuedLocal("p-short", "Check tests", "queued");
    const longMsg = makeQueuedLocal("p-long", "Check tests and mobile build", "queued");

    const model = buildQueueStripModel({
      serverQueue: ["Check tests…", "Check tests"],
      serverQueuedCount: 2,
      localQueued: [shortMsg, longMsg],
    });

    expect(model.queuedRows.map((r) => ({ key: r.key, text: r.text }))).toEqual([
      { key: "local:p-long", text: "Check tests and mobile build" },
      { key: "local:p-short", text: "Check tests" },
    ]);
  });

  it("shows local sending items, count-only local items, and unknownCount overflow cleanly", () => {
    const localQueued = makeQueuedLocal("p1", "From this browser", "queued");
    const localSending = makeQueuedLocal("p2", "Still sending now", "sending");

    // Count-only agent (serverQueue empty, serverQueuedCount = 3):
    // 2 local non-failed rows + 1 unknown from another device -> total 3, +1 more queued
    const model = buildQueueStripModel({
      serverQueue: [],
      serverQueuedCount: 3,
      localQueued: [localQueued, localSending],
    });

    expect(model.compact).toBe(false);
    expect(model.title).toBe("Queued (3)");
    expect(model.totalQueuedCount).toBe(3);
    expect(model.unknownCount).toBe(1);
    expect(model.hiddenQueuedCount).toBe(1);
    expect(model.queuedRows).toEqual([
      { key: "local:p1", text: "From this browser", status: "queued", pendingId: "p1" },
      { key: "local:p2", text: "Still sending now", status: "sending", pendingId: "p2" },
    ]);
  });

  it("caps non-failed queued rows at 3 while always keeping failed and conflict rows visible", () => {
    const failedConflict = makeQueuedLocal("p-conflict", "Conflict message", "failed", "Draft conflict");
    const failedNet = makeQueuedLocal("p-err", "Failed message", "failed", "Socket offline");

    const model = buildQueueStripModel({
      serverQueue: ["First", "Second", "Third", "Fourth", "Fifth"],
      serverQueuedCount: 5,
      localQueued: [failedConflict, failedNet],
      draftConflictPendingId: "p-conflict",
    });

    expect(model.title).toBe("Queued (5)");
    expect(model.queuedRows.map((r) => r.text)).toEqual(["First", "Second", "Third"]);
    expect(model.hiddenQueuedCount).toBe(2);
    expect(model.failedRows).toEqual([
      {
        key: "local:p-conflict",
        text: "Conflict message",
        status: "conflict",
        pendingId: "p-conflict",
      },
      {
        key: "local:p-err",
        text: "Failed message",
        status: "failed",
        pendingId: "p-err",
        error: "Socket offline",
      },
    ]);
    expect(model.visibleRows).toHaveLength(5);
  });

  it("stays visible with title 'Queued' when only failed/conflict rows exist", () => {
    const failed = makeQueuedLocal("p-err", "Retry me", "failed", "Request timed out");
    const model = buildQueueStripModel({
      serverQueue: [],
      serverQueuedCount: 0,
      localQueued: [failed],
    });
    expect(model.visible).toBe(true);
    expect(model.compact).toBe(false);
    expect(model.title).toBe("Queued");
    expect(model.totalQueuedCount).toBe(0);
    expect(model.failedRows).toHaveLength(1);
  });
});

describe("Composer unified queue strip SSR and TimelineList split", () => {
  it("renders sending, deduplicated queued, conflict, failed (Retry/Dismiss), and +K overflow in .queue-strip", () => {
    const localFull = makeQueuedLocal("p1", "Also check mobile viewport width", "queued");
    const localSending = makeQueuedLocal("p2", "Run build verification", "sending");
    const localConflict = makeQueuedLocal("p3", "Conflicted prompt", "failed", "Unsent draft");
    const localFailed = makeQueuedLocal("p4", "Timed out prompt", "failed", "Socket offline");

    const html = renderToStaticMarkup(
      React.createElement(
        Composer,
        baseComposerProps({
          queue: ["Also check mobile…", "Extra server item", "Fourth server item"],
          queuedCount: 4,
          pendingQueued: [localFull, localSending, localConflict, localFailed],
          draftConflictPendingId: "p3",
          canReadNow: true,
          onReadNow: () => {},
          onRetryPending: () => {},
          onDismissPending: () => {},
        }),
      ),
    );

    expect(html).toContain('class="queue-strip"');
    expect(html).not.toContain("queue-strip-compact");
    expect(html).toContain(">Queued (4)</span>");
    expect(html).toContain("Also check mobile viewport width");
    expect(html).not.toContain("Also check mobile…");
    expect(html).toContain("+1 more queued");
    expect(html).toContain("is-conflict");
    expect(html).toContain("Waiting for terminal draft");
    expect(html).toContain("is-failed");
    expect(html).toContain("Timed out prompt");
    expect(html).toContain("Socket offline");
    expect(html).toContain(">Retry</button>");
    expect(html).toContain(">Dismiss</button>");
    expect(html).toContain("Read now");
  });

  it("renders Sending… status for an in-flight queued message without duplicating in TimelineList", () => {
    const sendingQueued = makeQueuedLocal("p-send", "Follow up after tests", "sending");
    const activeEntries: ChatEntry[] = [
      { type: "user", id: "u1", at: 1_000, text: "Run the test suite", files: [] },
      { type: "tool", id: "t1", at: 1_200, name: "Bash", summary: "bun test", ok: null, detail: false },
    ];

    const composerHtml = renderToStaticMarkup(
      React.createElement(
        Composer,
        baseComposerProps({
          status: "working",
          pendingQueued: [sendingQueued],
        }),
      ),
    );
    expect(composerHtml).toContain("is-sending");
    expect(composerHtml).toContain("Follow up after tests");
    expect(composerHtml).toContain("Sending…");

    // TimelineList receives only non-queue pending items (empty here), keeping active WorkGroup intact
    const timelineHtml = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: activeEntries,
        status: "working",
        paneId: "pane-1",
        pendingMessages: [],
      }),
    );
    expect(timelineHtml).not.toContain("Follow up after tests");
    expect(timelineHtml).not.toContain("msg-user-row pending");
    expect(timelineHtml).toContain("work-group active");
  });

  it("keeps direct idle optimistic bubble in TimelineList without showing .queue-strip", () => {
    const directPending = createPendingMessage("pane-1", "Direct idle prompt", [], 1_000, "p-dir", "direct");

    const timelineHtml = renderToStaticMarkup(
      React.createElement(TimelineList, {
        entries: [],
        status: "idle",
        paneId: "pane-1",
        pendingMessages: [directPending],
      }),
    );
    const composerHtml = renderToStaticMarkup(
      React.createElement(
        Composer,
        baseComposerProps({
          status: "idle",
          queue: [],
          queuedCount: 0,
          pendingQueued: [],
        }),
      ),
    );

    expect(timelineHtml).toContain("Direct idle prompt");
    expect(timelineHtml).toContain("Sending…");
    expect(composerHtml).not.toContain("queue-strip");
  });
});
