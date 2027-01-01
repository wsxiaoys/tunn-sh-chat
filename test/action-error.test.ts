import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatEntry } from "../src/types.ts";
import {
  entriesSignature,
  hasConversationAdvanced,
  resolveActionErrorOnSnapshot,
} from "../web/src/App.tsx";

describe("stale actionError auto-clearing", () => {
  const baseEntries: ChatEntry[] = [
    { type: "user", id: "u1", at: 1_000, text: "Check status", files: [] },
    { type: "text", id: "a1", at: 2_000, text: "All green." },
  ];

  it("keeps actionError on unchanged SSE snapshots or initial baselines", () => {
    const sig = entriesSignature(baseEntries);
    const err = "Unable to reach daemon socket /tmp/daemon.sock: The operation timed out.";

    // Initial baseline (sig === "") does not clear
    expect(
      hasConversationAdvanced({ paneId: "p1", sig: "" }, "p1", sig),
    ).toBe(false);
    expect(
      resolveActionErrorOnSnapshot(err, { paneId: "p1", sig: "" }, "p1", sig),
    ).toBe(err);

    // Identical snapshot for same pane keeps error visible
    expect(
      hasConversationAdvanced({ paneId: "p1", sig }, "p1", sig),
    ).toBe(false);
    expect(
      resolveActionErrorOnSnapshot(err, { paneId: "p1", sig }, "p1", sig),
    ).toBe(err);

    // Mismatched pane baseline does not clear
    expect(
      resolveActionErrorOnSnapshot(err, { paneId: "p-other", sig }, "p1", "99:x:1"),
    ).toBe(err);

    // Already-null error remains null
    expect(
      resolveActionErrorOnSnapshot(null, { paneId: "p1", sig }, "p1", sig),
    ).toBeNull();
  });

  it("clears actionError when a fresh SSE chat snapshot advances the conversation", () => {
    const prevSig = entriesSignature(baseEntries);
    const err = "Unable to reach daemon socket /tmp/daemon.sock: The operation timed out.";

    // New user or assistant entry arrives
    const withNewEntry: ChatEntry[] = [
      ...baseEntries,
      { type: "user", id: "u2", at: 3_000, text: "Next prompt", files: [] },
    ];
    expect(
      resolveActionErrorOnSnapshot(
        err,
        { paneId: "p1", sig: prevSig },
        "p1",
        entriesSignature(withNewEntry),
      ),
    ).toBeNull();

    // Streaming growth on the tail assistant entry clears error
    const withLongerTail: ChatEntry[] = [
      baseEntries[0]!,
      { type: "text", id: "a1", at: 2_000, text: "All green. Ready for next step." },
    ];
    expect(
      resolveActionErrorOnSnapshot(
        err,
        { paneId: "p1", sig: prevSig },
        "p1",
        entriesSignature(withLongerTail),
      ),
    ).toBeNull();

    // Tool entry transitioning ok: null -> true clears error
    const toolPending: ChatEntry[] = [
      {
        type: "tool",
        id: "t1",
        at: 4_000,
        name: "Bash",
        summary: "bun test",
        ok: null,
        detail: false,
      },
    ];
    const toolDone: ChatEntry[] = [
      {
        type: "tool",
        id: "t1",
        at: 4_000,
        name: "Bash",
        summary: "bun test",
        ok: true,
        detail: true,
        tool_detail: { output: "130 pass" },
      },
    ];
    expect(
      resolveActionErrorOnSnapshot(
        err,
        { paneId: "p1", sig: entriesSignature(toolPending) },
        "p1",
        entriesSignature(toolDone),
      ),
    ).toBeNull();
  });

  it("wires setActionError(null) on draft edit, send, retry, action, and advancing snapshots in App.tsx", () => {
    const appSource = readFileSync(
      join(import.meta.dir, "..", "web", "src", "App.tsx"),
      "utf8",
    );
    expect(appSource).toMatch(/const handleDraftChange = useCallback\([\s\S]*?setActionError\(null\);/);
    expect(appSource).toMatch(/const handleSend = \([\s\S]*?setActionError\(null\);/);
    expect(appSource).toMatch(/const handleRetryPending = useCallback\([\s\S]*?setActionError\(null\);/);
    expect(appSource).toMatch(/const handleAction = async \([\s\S]*?setActionError\(null\);/);
    expect(appSource).toContain("resolveActionErrorOnSnapshot(prevErr, prev, currentPaneId, nextSig)");
  });
});
