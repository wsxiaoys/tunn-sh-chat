import { describe, expect, it } from "bun:test";
import {
  entriesHaveTextAfter,
  isCompactingActive,
  mergeChatDelta,
  prependOlderPage,
  shouldShowStreamingText,
} from "../src/chat-merge.ts";
import type { ChatEntry, ChatResponse, WritingEvent } from "../src/types.ts";
import { buildPictureUrl } from "../web/src/EntryPictures.tsx";
import {
  createPaneSseController,
  EVENT_SOURCE_OPEN,
  type EventSourceLike,
  type SseEventLike,
} from "../web/src/sse-lifecycle.ts";
import { buildToolDetailUrl } from "../web/src/ToolRow.tsx";

function makeChat(overrides: Partial<ChatResponse> = {}): ChatResponse {
  return {
    pane: {
      id: "p1",
      title: "claude",
      app: "claude",
      workspace: "ws-1",
      workspace_label: "dev",
      cwd: "/repo",
      cwd_label: "repo",
      active: true,
      agent: { id: "claude", name: "Claude Code" },
      status: "idle",
      has_transcript: true,
    },
    from: "record",
    conversation: "conv-1.jsonl",
    fresh: true,
    before: "cursor-before-1",
    after: "cursor-after-1",
    entries: [
      { type: "user", id: "10.0", at: 1000, text: "Hello", files: [] },
      {
        type: "tool",
        id: "20.0",
        at: 1010,
        name: "Bash",
        summary: "bun test",
        ok: null,
        detail: true,
      },
    ],
    question: null,
    updated_at: 1010,
    ...overrides,
  };
}

describe("chat-merge incremental sync and upward pagination", () => {
  it("merges incremental after deltas in place by entry id, appends new entries, and preserves before cursor", () => {
    const base = makeChat();
    const delta = makeChat({
      fresh: false,
      before: null,
      after: "cursor-after-2",
      entries: [
        {
          type: "tool",
          id: "20.0",
          at: 1010,
          name: "Bash",
          summary: "bun test",
          ok: true,
          detail: true,
          pictures: 1,
        },
        {
          type: "text",
          id: "30.0",
          at: 1020,
          text: "All tests pass.",
        },
      ],
      worked: 42_000,
      worked_whole: true,
      goal: { text: "Finish T-597", state: "active" },
    });

    const merged = mergeChatDelta(base, delta);
    expect(merged.fresh).toBe(true);
    expect(merged.before).toBe("cursor-before-1");
    expect(merged.after).toBe("cursor-after-2");
    expect(merged.entries).toHaveLength(3);
    expect(merged.entries[1]).toMatchObject({ id: "20.0", ok: true, pictures: 1 });
    expect(merged.entries[2]).toMatchObject({ id: "30.0", text: "All tests pass." });
    expect(merged.worked).toBe(42_000);
    expect(merged.goal).toEqual({ text: "Finish T-597", state: "active" });
  });

  it("replaces entire snapshot when fresh is true or conversation switches", () => {
    const base = makeChat();
    const switched = makeChat({
      conversation: "conv-2.jsonl",
      fresh: false,
      before: null,
      after: "c2-after",
      entries: [{ type: "user", id: "1.0", at: 2000, text: "New chat", files: [] }],
    });
    expect(mergeChatDelta(base, switched)).toBe(switched);

    const rewound = makeChat({
      fresh: true,
      before: null,
      after: "rewound-after",
      entries: [{ type: "user", id: "10.0", at: 1000, text: "Rewound", files: [] }],
    });
    expect(mergeChatDelta(base, rewound)).toBe(rewound);
  });

  it("prepends older pages, deduplicates overlapping entry ids keeping newer state, and updates before cursor", () => {
    const current = makeChat({
      before: "cursor-before-1",
      after: "cursor-after-2",
      entries: [
        { type: "user", id: "10.0", at: 1000, text: "Newer version", files: [] },
        { type: "text", id: "30.0", at: 1020, text: "Reply", files: undefined } as ChatEntry,
      ],
    });
    const older = makeChat({
      fresh: false,
      before: null,
      after: null,
      entries: [
        { type: "user", id: "1.0", at: 500, text: "Earlier prompt", files: [] },
        { type: "text", id: "5.0", at: 600, text: "Earlier reply" },
        { type: "user", id: "10.0", at: 1000, text: "Older duplicate", files: [] },
      ],
    });

    const combined = prependOlderPage(current, older);
    expect(combined.before).toBeNull();
    expect(combined.after).toBe("cursor-after-2");
    expect(combined.entries.map((e) => e.id)).toEqual(["1.0", "5.0", "10.0", "30.0"]);
    expect((combined.entries[2] as Extract<ChatEntry, { type: "user" }>).text).toBe(
      "Newer version",
    );

    // Ignores mismatched conversation
    const wrongConv = prependOlderPage(current, { ...older, conversation: "other.jsonl" });
    expect(wrongConv).toBe(current);
  });

  it("reconciles live streaming WritingEvent cleanly with zero duplicate flash once finalized entry arrives", () => {
    const base = makeChat();
    const writing: WritingEvent = {
      conversation: "conv-1.jsonl",
      after: "20.0",
      text: "Streaming answer so far…",
    };

    // Visible while no text entry exists after 20.0
    expect(entriesHaveTextAfter(base.entries, "20.0")).toBe(false);
    expect(shouldShowStreamingText(writing, base)).toBe("Streaming answer so far…");

    // Immediately suppressed once finalized text entry arrives after 20.0
    const finalized = mergeChatDelta(
      base,
      makeChat({
        fresh: false,
        before: null,
        after: "cursor-after-2",
        entries: [{ type: "text", id: "30.0", at: 1030, text: "Streaming answer complete." }],
      }),
    );
    expect(entriesHaveTextAfter(finalized.entries, "20.0")).toBe(true);
    expect(shouldShowStreamingText(writing, finalized)).toBeNull();

    // Suppressed for mismatched conversation
    expect(
      shouldShowStreamingText({ ...writing, conversation: "other.jsonl" }, base),
    ).toBeNull();

    // Empty anchor suppresses once any text appears
    const emptyChat = makeChat({ entries: [] });
    expect(
      shouldShowStreamingText(
        { conversation: "conv-1.jsonl", after: null, text: "First words" },
        emptyChat,
      ),
    ).toBe("First words");
    expect(
      shouldShowStreamingText(
        { conversation: "conv-1.jsonl", after: null, text: "First words" },
        finalized,
      ),
    ).toBeNull();

    // Compacting check
    expect(
      isCompactingActive(
        { conversation: "conv-1.jsonl", after: null, text: "", compacts: true },
        base,
      ),
    ).toBe(true);
    expect(
      isCompactingActive(
        { conversation: "other.jsonl", after: null, text: "", compacts: true },
        base,
      ),
    ).toBe(false);
  });

  it("builds properly encoded lazy detail and inline picture URLs", () => {
    expect(buildToolDetailUrl("pane/1", "128.0", "conv 1.jsonl")).toBe(
      "/api/panes/pane%2F1/chat/128.0?conversation=conv+1.jsonl",
    );
    expect(buildToolDetailUrl("p1", "128.0", "sub.jsonl", "task-1")).toBe(
      "/api/panes/p1/chat/128.0?conversation=sub.jsonl&helper=task-1",
    );
    expect(buildPictureUrl("p1", "42.0", 2, "conv.jsonl")).toBe(
      "/api/panes/p1/chat/42.0/2?conversation=conv.jsonl",
    );
  });

  it("routes SSE writing events through createPaneSseController", () => {
    const listeners = new Map<string, Set<(event: SseEventLike) => void>>();
    const fakeEs: EventSourceLike = {
      readyState: EVENT_SOURCE_OPEN,
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      close() {},
    };

    const writingPayloads: string[] = [];
    const ctrl = createPaneSseController({
      url: "/api/panes/p1/events",
      createEventSource: () => fakeEs,
      doc: null,
      win: null,
      onStateChange() {},
      onChatData() {},
      onWritingData(raw) {
        writingPayloads.push(raw);
      },
      onServerError() {},
    });

    try {
      for (const fn of listeners.get("writing") ?? []) {
        fn({ data: JSON.stringify({ conversation: "c1", after: "e1", text: "hi" }) });
      }
      expect(writingPayloads).toHaveLength(1);
      expect(JSON.parse(writingPayloads[0]!)).toEqual({
        conversation: "c1",
        after: "e1",
        text: "hi",
      });
      expect(ctrl.getState()).toBe("open");
    } finally {
      ctrl.dispose();
    }
  });
});
