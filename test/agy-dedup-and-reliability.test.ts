import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeFilePrefixStamp,
  extractEntryByteOffset,
  filterEntriesByActiveOffsets,
  foldAgyTranscriptOffsets,
  invalidateAgyFoldCache,
  isPrefixUnchanged,
  parseByteOffsetCursor,
} from "../src/agy-dedup.ts";
import { mergeChatDelta } from "../src/chat-merge.ts";
import { ChatService, ChatServiceError } from "../src/chat-service.ts";
import type { MuxerClientLike, MuxerInputRequest, MuxerTab } from "../src/muxer-client.ts";
import { createPaneWatcherHub, startServer } from "../src/server.ts";
import type { ChatResponse, PanesResponse, PaneSummary } from "../src/types.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";
const agyAgent = agentOf("agy")!;
const claudeAgent = agentOf("claude")!;
import {
  buildHashRootRoute,
  buildOfflinePanesState,
  fetchPanesWithOfflineFallback,
  overlayLivePane,
  overlayLivePaneInList,
  resolveDesktopPaneAfterList,
} from "../web/src/App.tsx";
import { Composer } from "../web/src/Composer.tsx";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeAgyTranscript(lines: Array<Record<string, unknown>>): string {
  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

function makeTab(id: string, overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
    id,
    title: "agy",
    app: "agy",
    workspace: "ws-1",
    workspace_label: "work",
    cwd: "/tmp/demo",
    cwd_label: "demo",
    active: true,
    status: { state: "idle" },
    foreground: { pid: 1234, name: "agy", argv: ["agy"], cwd: "/tmp/demo" },
    ...overrides,
  };
}

function makePaneSummary(id: string, overrides: Partial<PaneSummary> = {}): PaneSummary {
  return {
    id,
    title: `Pane ${id}`,
    app: "claude",
    workspace: "ws-1",
    workspace_label: "work",
    cwd: "/tmp/demo",
    cwd_label: "demo",
    active: false,
    agent: { id: "claude", name: "Claude Code" },
    status: "idle",
    has_transcript: true,
    ...overrides,
  };
}

describe("agy-dedup pure helpers (prefix stamp & step_index folding)", () => {
  it("parses byte-offset cursors and extracts entry byte offsets safely", () => {
    expect(parseByteOffsetCursor("0")).toBe(0);
    expect(parseByteOffsetCursor("4096")).toBe(4096);
    expect(parseByteOffsetCursor("12.34")).toBeNull();
    expect(parseByteOffsetCursor("0,10,1")).toBeNull();
    expect(parseByteOffsetCursor("-5")).toBeNull();
    expect(parseByteOffsetCursor(null)).toBeNull();

    expect(extractEntryByteOffset("128.0")).toBe(128);
    expect(extractEntryByteOffset("128.0f")).toBe(128);
    expect(extractEntryByteOffset("128.0h")).toBe(128);
    expect(extractEntryByteOffset("128.0n1")).toBe(128);
    expect(extractEntryByteOffset("synthetic-id")).toBeNull();
  });

  it("computeFilePrefixStamp & isPrefixUnchanged detect append vs in-place rewrite, shrink, and inode swap", async () => {
    const dir = makeTempDir("tunn-chat-stamp-");
    try {
      const filePath = join(dir, "transcript_full.jsonl");
      const line1 = `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi" })}\n`;
      const line2 = `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "hello" })}\n`;
      writeFileSync(filePath, line1 + line2);

      const initialBytes = Buffer.byteLength(line1 + line2, "utf8");
      const stamp = await computeFilePrefixStamp(filePath, initialBytes);
      expect(stamp).not.toBeNull();
      expect(stamp!.afterByte).toBe(initialBytes);
      expect(await isPrefixUnchanged(filePath, stamp!)).toBe(true);

      // Pure append leaves [0, afterByte) intact
      const line3 = `${JSON.stringify({ step_index: 2, type: "USER_INPUT", content: "next" })}\n`;
      writeFileSync(filePath, line1 + line2 + line3);
      expect(await isPrefixUnchanged(filePath, stamp!)).toBe(true);

      // In-place rewrite modifying earlier bytes invalidates stamp even when size >= afterByte
      const mutated1 = `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hi expanded!" })}\n`;
      writeFileSync(filePath, mutated1 + line2 + line3);
      expect(await isPrefixUnchanged(filePath, stamp!)).toBe(false);

      // Same-size in-place rewrite invalidates stamp
      writeFileSync(filePath, line1 + line2);
      const stamp2 = await computeFilePrefixStamp(filePath, initialBytes);
      expect(stamp2).not.toBeNull();
      const sameSizeMutated = line1.replace('"hi"', '"HO"') + line2;
      expect(Buffer.byteLength(sameSizeMutated, "utf8")).toBe(initialBytes);
      writeFileSync(filePath, sameSizeMutated);
      expect(await isPrefixUnchanged(filePath, stamp2!)).toBe(false);

      // File truncation (size < afterByte) invalidates stamp
      writeFileSync(filePath, line1);
      expect(await isPrefixUnchanged(filePath, stamp2!)).toBe(false);

      // Inode swap with identical bytes invalidates stamp
      writeFileSync(filePath, line1 + line2);
      const stamp3 = await computeFilePrefixStamp(filePath, initialBytes);
      expect(stamp3).not.toBeNull();
      const altPath = join(dir, "transcript_alt.jsonl");
      writeFileSync(altPath, line1 + line2);
      unlinkSync(filePath);
      renameSync(altPath, filePath);
      expect(await isPrefixUnchanged(filePath, stamp3!)).toBe(false);

      // afterByte === 0 hashes empty prefix cleanly
      const zeroStamp = await computeFilePrefixStamp(filePath, 0);
      expect(zeroStamp).not.toBeNull();
      expect(await isPrefixUnchanged(filePath, zeroStamp!)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("foldAgyTranscriptOffsets drops byte-identical duplicate step_index and pops/replaces on rewind with UTF-8 byte accuracy", async () => {
    const dir = makeTempDir("tunn-chat-fold-");
    try {
      const filePath = join(dir, "transcript_full.jsonl");
      const userLine = {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2027-01-01T00:00:00Z",
        content: "<USER_REQUEST>Plan 🚀 — multi-byte UTF-8 check</USER_REQUEST>",
      };
      const planLine = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T00:00:01Z",
        content: "Here is the implementation plan.",
      };
      const raw = makeAgyTranscript([
        userLine,
        planLine,
        planLine,
        planLine,
        planLine,
        planLine,
        planLine,
        planLine,
      ]);
      writeFileSync(filePath, raw);

      const userByteLen = Buffer.byteLength(`${JSON.stringify(userLine)}\n`, "utf8");
      const planByteLen = Buffer.byteLength(`${JSON.stringify(planLine)}\n`, "utf8");

      const folded = await foldAgyTranscriptOffsets(filePath);
      expect(folded).not.toBeNull();
      // Keeps only first occurrence of step 0 and step 1
      expect([...folded!.activeOffsets].sort((a, b) => a - b)).toEqual([0, userByteLen]);
      expect(folded!.maxStepIndex).toBe(1);
      expect(folded!.hadNonMonotonicAfter(userByteLen + planByteLen)).toBe(true);
      expect(folded!.hadNonMonotonicAfter(Buffer.byteLength(raw, "utf8"))).toBe(false);

      // Filtering preserves synthetic IDs and keeps only active byte offsets
      const filtered = filterEntriesByActiveOffsets(
        [
          { id: "0.0", text: "u" },
          { id: `${userByteLen}.0`, text: "first" },
          { id: `${userByteLen + planByteLen}.0`, text: "dup-1" },
          { id: `${userByteLen + planByteLen}.0f`, text: "dup-files" },
          { id: "synthetic-note", text: "keep-me" },
        ],
        folded!.activeOffsets,
      );
      expect(filtered.map((e) => e.id)).toEqual(["0.0", `${userByteLen}.0`, "synthetic-note"]);

      // Now append step 2, then replace step 1 with updated content (rewind)
      const step2Line = {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T00:00:02Z",
        content: "Follow-up step 2",
      };
      const planV2Line = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T00:00:03Z",
        content: "Updated implementation plan v2.",
      };
      const beforeV2 = makeAgyTranscript([userLine, planLine, step2Line]);
      const v2Offset = Buffer.byteLength(beforeV2, "utf8");
      writeFileSync(filePath, beforeV2 + `${JSON.stringify(planV2Line)}\n`);
      invalidateAgyFoldCache(filePath);

      const foldedV2 = await foldAgyTranscriptOffsets(filePath);
      expect(foldedV2).not.toBeNull();
      // Both old step 1 and step 2 are popped; only step 0 and new step 1 remain active
      expect([...foldedV2!.activeOffsets].sort((a, b) => a - b)).toEqual([0, v2Offset]);
      expect(foldedV2!.maxStepIndex).toBe(1);
      expect(foldedV2!.hadNonMonotonicAfter(v2Offset)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Repro 1 & Repro 2 integration: agy dedup, replacement rewind, and in-place rewrite guard", () => {
  it("Repro 1: 7 repeated step_index=1 PLANNER_RESPONSE lines render 1 assistant entry, and replacement forces fresh: true", async () => {
    const dir = makeTempDir("tunn-chat-repro1-");
    try {
      const logDir = join(dir, "brain", "conv-1", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const transcriptPath = join(logDir, "transcript_full.jsonl");

      const userStep = {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2027-01-01T01:00:00Z",
        content: "<USER_REQUEST>Draft a rollout plan</USER_REQUEST>",
      };
      const planStep = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T01:00:01Z",
        content: "Step 1: Verify health. Step 2: Roll out gradually.",
      };
      writeFileSync(
        transcriptPath,
        makeAgyTranscript([
          userStep,
          planStep,
          planStep,
          planStep,
          planStep,
          planStep,
          planStep,
          planStep,
        ]),
      );

      const tab = makeTab("agy-1", { cwd: dir });
      const muxer: MuxerClientLike = {
        sockPath: "/tmp/repro1.sock",
        async listTabs() {
          return { muxer: "fake", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: "> " };
        },
        async sendInput() {
          return { ok: true };
        },
      };

      const agyWithFixedRecord = {
        ...agyAgent,
        records: {
          ...agyAgent.records!,
          of: async () => [transcriptPath],
          own: async () => transcriptPath,
        },
      };

      const service = new ChatService(muxer, {
        resolveAgent: () => ({
          info: { id: "agy", name: "Antigravity" },
          agent: agyWithFixedRecord,
        }),
      });

      // 1. Initial getPaneChat returns exactly 1 assistant text entry (not 7)
      const chat = await service.getPaneChat("agy-1");
      const textEntries = chat.entries.filter((e) => e.type === "text");
      expect(textEntries).toHaveLength(1);
      expect(textEntries[0]?.text).toBe("Step 1: Verify health. Step 2: Roll out gradually.");

      // 2. Initial pollPaneState returns 1 assistant text entry and a fileStamp
      const poll1 = await service.pollPaneState("agy-1", {
        recordPath: null,
        after: null,
        mark: null,
        fileStamp: null,
      });
      expect(poll1.chat.fresh).toBe(true);
      expect(poll1.chat.entries.filter((e) => e.type === "text")).toHaveLength(1);
      expect(poll1.fileStamp).not.toBeNull();

      let clientSnapshot: ChatResponse = mergeChatDelta(null, poll1.chat);

      // 3. Append a replacement step_index: 1 with updated content
      const updatedPlan = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T01:00:05Z",
        content: "Revised plan: run canary first, then 100%.",
      };
      writeFileSync(
        transcriptPath,
        readFileSync(transcriptPath, "utf8") + `${JSON.stringify(updatedPlan)}\n`,
      );

      const poll2 = await service.pollPaneState("agy-1", {
        recordPath: poll1.recordPath,
        after: poll1.chat.after,
        mark: poll1.mark,
        fileStamp: poll1.fileStamp,
      });
      // Non-monotonic replacement must force fresh: true so old entry is retired
      expect(poll2.chat.fresh).toBe(true);
      const poll2Texts = poll2.chat.entries.filter((e) => e.type === "text");
      expect(poll2Texts).toHaveLength(1);
      expect(poll2Texts[0]?.text).toBe("Revised plan: run canary first, then 100%.");

      clientSnapshot = mergeChatDelta(clientSnapshot, poll2.chat);
      const mergedTexts = clientSnapshot.entries.filter((e) => e.type === "text");
      expect(mergedTexts).toHaveLength(1);
      expect(mergedTexts[0]?.text).toBe("Revised plan: run canary first, then 100%.");

      // 4. HTTP ?after= delta against replaced step_index also forces fresh: true
      const deltaRes = await service.getPaneChat("agy-1", {
        after: poll1.chat.after!,
        conversation: poll1.chat.conversation!,
      });
      expect(deltaRes.fresh).toBe(true);
      expect(deltaRes.entries.filter((e) => e.type === "text")).toHaveLength(1);
      expect(deltaRes.entries.find((e) => e.type === "text")?.text).toBe(
        "Revised plan: run canary first, then 100%.",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aligns duplicate byte-identical USER_INPUT and replayed [step 0 USER_INPUT, step 1 PLANNER_RESPONSE] with jsonl standing()", async () => {
    const dir = makeTempDir("tunn-chat-user-input-dup-");
    try {
      const logDir = join(dir, "brain", "conv-user-dup", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const transcriptPath = join(logDir, "transcript_full.jsonl");

      const userStep0 = {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2027-01-01T01:10:00Z",
        content: "<USER_REQUEST>Summarize the diff</USER_REQUEST>",
      };
      const planStep1 = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T01:10:01Z",
        content: "Here is the summary.",
      };
      const userStep2 = {
        step_index: 2,
        type: "USER_INPUT",
        created_at: "2027-01-01T01:10:02Z",
        content: "<USER_REQUEST>Any edge cases?</USER_REQUEST>",
      };

      const tab = makeTab("agy-user-dup", { cwd: dir });
      const muxer: MuxerClientLike = {
        sockPath: "/tmp/user-dup.sock",
        async listTabs() {
          return { muxer: "fake", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: "> " };
        },
        async sendInput() {
          return { ok: true };
        },
      };

      const agyWithFixedRecord = {
        ...agyAgent,
        records: {
          ...agyAgent.records!,
          of: async () => [transcriptPath],
          own: async () => transcriptPath,
        },
      };

      const service = new ChatService(muxer, {
        resolveAgent: () => ({
          info: { id: "agy", name: "Antigravity" },
          agent: agyWithFixedRecord,
        }),
      });

      // (a) Consecutive byte-identical USER_INPUT at step_index: 0 followed by PLANNER_RESPONSE
      writeFileSync(transcriptPath, makeAgyTranscript([userStep0, userStep0, planStep1]));
      invalidateAgyFoldCache(transcriptPath);

      const user0Len = Buffer.byteLength(`${JSON.stringify(userStep0)}\n`, "utf8");
      const foldedA = await foldAgyTranscriptOffsets(transcriptPath);
      expect(foldedA).not.toBeNull();
      // standing() rewinds on the second USER_INPUT at step 0, so activeOffsets keeps the second offset
      expect([...foldedA!.activeOffsets].sort((a, b) => a - b)).toEqual([user0Len, user0Len * 2]);

      const chatA = await service.getPaneChat("agy-user-dup");
      const userEntriesA = chatA.entries.filter((e) => e.type === "user");
      const textEntriesA = chatA.entries.filter((e) => e.type === "text");
      expect(userEntriesA).toHaveLength(1);
      expect(userEntriesA[0]?.text).toBe("Summarize the diff");
      expect(textEntriesA).toHaveLength(1);
      expect(textEntriesA[0]?.text).toBe("Here is the summary.");

      // Also verify consecutive byte-identical USER_INPUT at step_index > 0 (step 2 after [0, 1, 2])
      writeFileSync(transcriptPath, makeAgyTranscript([userStep0, planStep1, userStep2, userStep2]));
      invalidateAgyFoldCache(transcriptPath);
      const chatStep2Dup = await service.getPaneChat("agy-user-dup");
      expect(chatStep2Dup.entries.filter((e) => e.type === "user").map((e) => e.text)).toEqual([
        "Summarize the diff",
        "Any edge cases?",
      ]);
      expect(chatStep2Dup.entries.filter((e) => e.type === "text")).toHaveLength(1);

      // (b) Byte-identical [step 0 USER_INPUT, step 1 PLANNER_RESPONSE] replay
      writeFileSync(transcriptPath, makeAgyTranscript([userStep0, planStep1]));
      invalidateAgyFoldCache(transcriptPath);
      const pollInitial = await service.pollPaneState("agy-user-dup", {
        recordPath: null,
        after: null,
        mark: null,
        fileStamp: null,
      });
      expect(pollInitial.chat.entries.filter((e) => e.type === "user")).toHaveLength(1);
      expect(pollInitial.chat.entries.filter((e) => e.type === "text")).toHaveLength(1);

      // Append an exact byte-identical replay of [step 0 USER_INPUT, step 1 PLANNER_RESPONSE]
      writeFileSync(
        transcriptPath,
        makeAgyTranscript([userStep0, planStep1, userStep0, planStep1]),
      );

      const chatReplay = await service.getPaneChat("agy-user-dup");
      expect(chatReplay.entries.filter((e) => e.type === "user")).toHaveLength(1);
      expect(chatReplay.entries.filter((e) => e.type === "user")[0]?.text).toBe("Summarize the diff");
      expect(chatReplay.entries.filter((e) => e.type === "text")).toHaveLength(1);
      expect(chatReplay.entries.filter((e) => e.type === "text")[0]?.text).toBe("Here is the summary.");

      const pollReplay = await service.pollPaneState("agy-user-dup", {
        recordPath: pollInitial.recordPath,
        after: pollInitial.chat.after,
        mark: pollInitial.mark,
        fileStamp: pollInitial.fileStamp,
      });
      expect(pollReplay.chat.fresh).toBe(true);
      expect(pollReplay.chat.entries.filter((e) => e.type === "user")).toHaveLength(1);
      expect(pollReplay.chat.entries.filter((e) => e.type === "text")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never drops concurrent agy appends occurring between initial fold and records.read", async () => {
    const dir = makeTempDir("tunn-chat-concurrent-append-");
    try {
      const logDir = join(dir, "brain", "conv-race", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const transcriptPath = join(logDir, "transcript_full.jsonl");

      const step0 = {
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2027-01-01T01:20:00Z",
        content: "<USER_REQUEST>Initial question</USER_REQUEST>",
      };
      const step1 = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T01:20:01Z",
        content: "Initial answer.",
      };
      const step2 = {
        step_index: 2,
        type: "USER_INPUT",
        created_at: "2027-01-01T01:20:02Z",
        content: "<USER_REQUEST>Concurrent follow-up</USER_REQUEST>",
      };
      const step3 = {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T01:20:03Z",
        content: "Concurrent reply.",
      };
      const step4 = {
        step_index: 4,
        type: "USER_INPUT",
        created_at: "2027-01-01T01:20:04Z",
        content: "<USER_REQUEST>Second concurrent turn</USER_REQUEST>",
      };

      writeFileSync(transcriptPath, makeAgyTranscript([step0, step1]));

      const tab = makeTab("agy-race", { cwd: dir });
      const muxer: MuxerClientLike = {
        sockPath: "/tmp/race.sock",
        async listTabs() {
          return { muxer: "fake", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: "> " };
        },
        async sendInput() {
          return { ok: true };
        },
      };

      const realRead = agyAgent.records!.read.bind(agyAgent.records!);
      let pendingAppend: string | null = null;

      const agyWithRacingRead = {
        ...agyAgent,
        records: {
          ...agyAgent.records!,
          of: async () => [transcriptPath],
          own: async () => transcriptPath,
          async read(record: string, from?: Parameters<typeof realRead>[1]) {
            if (pendingAppend !== null) {
              const extra = pendingAppend;
              pendingAppend = null;
              writeFileSync(record, readFileSync(record, "utf8") + extra);
            }
            return realRead(record, from);
          },
        },
      };

      const service = new ChatService(muxer, {
        resolveAgent: () => ({
          info: { id: "agy", name: "Antigravity" },
          agent: agyWithRacingRead,
        }),
      });

      // 1. Prime foldCache and poll state on [step0, step1]
      const poll1 = await service.pollPaneState("agy-race", {
        recordPath: null,
        after: null,
        mark: null,
        fileStamp: null,
      });
      expect(poll1.chat.entries.filter((e) => e.type === "text")).toHaveLength(1);
      let snapshot = mergeChatDelta(null, poll1.chat);

      // 2. Append step2 so mark changes, and schedule step3 to land right as records.read runs
      //    (strictly after pollPaneState's initial foldAgyTranscriptOffsets pre-check!)
      writeFileSync(transcriptPath, makeAgyTranscript([step0, step1, step2]));
      pendingAppend = `${JSON.stringify(step3)}\n`;

      const poll2 = await service.pollPaneState("agy-race", {
        recordPath: poll1.recordPath,
        after: poll1.chat.after,
        mark: poll1.mark,
        fileStamp: poll1.fileStamp,
      });
      expect(poll2.unchangedTranscript).toBe(false);
      // Both step2 and concurrently-appended step3 must be returned and never dropped by stale fold
      expect(poll2.chat.entries.filter((e) => e.type === "user").map((e) => e.text)).toEqual([
        "Concurrent follow-up",
      ]);
      expect(poll2.chat.entries.filter((e) => e.type === "text").map((e) => e.text)).toEqual([
        "Concurrent reply.",
      ]);

      snapshot = mergeChatDelta(snapshot, poll2.chat);
      expect(snapshot.entries.filter((e) => e.type === "text").map((e) => e.text)).toEqual([
        "Initial answer.",
        "Concurrent reply.",
      ]);

      // 3. Also test a concurrent non-monotonic replacement landing inside records.read during delta poll
      writeFileSync(transcriptPath, makeAgyTranscript([step0, step1, step2, step3, step4]));
      const replacedStep3 = {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T01:20:05Z",
        content: "Replaced concurrent reply v2.",
      };
      pendingAppend = `${JSON.stringify(replacedStep3)}\n`;

      const poll3 = await service.pollPaneState("agy-race", {
        recordPath: poll2.recordPath,
        after: poll2.chat.after,
        mark: poll2.mark,
        fileStamp: poll2.fileStamp,
      });
      // Non-monotonic append discovered after records.read must trigger fresh: true fallback
      expect(poll3.chat.fresh).toBe(true);
      expect(poll3.chat.entries.filter((e) => e.type === "text").map((e) => e.text)).toEqual([
        "Initial answer.",
        "Replaced concurrent reply v2.",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Repro 2: in-place file rewrites shifting byte offsets across 7 poll ticks force fresh: true and keep 1 assistant entry in both PaneWatcher and client mergeChatDelta", async () => {
    const dir = makeTempDir("tunn-chat-repro2-");
    try {
      const logDir = join(dir, "brain", "conv-2", ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      const transcriptPath = join(logDir, "transcript_full.jsonl");

      const writeVersion = (tick: number) => {
        // Earlier step grows by padding on each tick, shifting line 2 byte offset while size >= after
        const padding = "x".repeat(tick * 12);
        writeFileSync(
          transcriptPath,
          makeAgyTranscript([
            {
              step_index: 0,
              type: "USER_INPUT",
              created_at: "2027-01-01T02:00:00Z",
              content: `<USER_REQUEST>Build feature ${padding}</USER_REQUEST>`,
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2027-01-01T02:00:01Z",
              content: "Implementation plan ready.",
            },
          ]),
        );
      };

      writeVersion(0);

      const tab = makeTab("agy-2", { cwd: dir });
      const muxer: MuxerClientLike = {
        sockPath: "/tmp/repro2.sock",
        async listTabs() {
          return { muxer: "fake", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: "> " };
        },
        async sendInput() {
          return { ok: true };
        },
      };

      const agyWithFixedRecord = {
        ...agyAgent,
        records: {
          ...agyAgent.records!,
          of: async () => [transcriptPath],
          own: async () => transcriptPath,
        },
      };

      const service = new ChatService(muxer, {
        resolveAgent: () => ({
          info: { id: "agy", name: "Antigravity" },
          agent: agyWithFixedRecord,
        }),
      });

      // Drive 7 incremental pollPaneState ticks with in-place prefix growth
      let state = {
        recordPath: null as string | null,
        after: null as string | null,
        mark: null as string | null,
        fileStamp: null as Awaited<ReturnType<typeof computeFilePrefixStamp>>,
      };
      let clientSnapshot: ChatResponse | null = null;

      for (let tick = 0; tick < 7; tick++) {
        writeVersion(tick);
        const res = await service.pollPaneState("agy-2", state);
        expect(res.chat.fresh).toBe(true);
        clientSnapshot = mergeChatDelta(clientSnapshot, res.chat);
        const texts = clientSnapshot.entries.filter((e) => e.type === "text");
        expect(texts).toHaveLength(1);
        expect(texts[0]?.text).toBe("Implementation plan ready.");

        state = {
          recordPath: res.recordPath,
          after: res.chat.after,
          mark: res.mark,
          fileStamp: res.fileStamp ?? null,
        };
      }

      // Also verify same-size in-place rewrite (unchanged stat.size / mark) invalidates fast path
      const exactSameSize = readFileSync(transcriptPath, "utf8").replace(
        "Implementation plan ready.",
        "Implementation plan DONE!!",
      );
      expect(Buffer.byteLength(exactSameSize, "utf8")).toBe(
        Buffer.byteLength(readFileSync(transcriptPath, "utf8"), "utf8"),
      );
      writeFileSync(transcriptPath, exactSameSize);
      const sameSizePoll = await service.pollPaneState("agy-2", state);
      expect(sameSizePoll.unchangedTranscript).toBe(false);
      expect(sameSizePoll.chat.fresh).toBe(true);
      expect(sameSizePoll.chat.entries.filter((e) => e.type === "text")[0]?.text).toBe(
        "Implementation plan DONE!!",
      );

      // Verify PaneWatcher hub (server.ts) preserves fileStamp across SSE polls and never accumulates duplicates
      const hub = createPaneWatcherHub(service, 40);
      const decoder = new TextDecoder();
      const receivedChats: ChatResponse[] = [];
      let rawBuffer = "";
      const ac = new AbortController();

      writeVersion(10);
      const detach = hub.attachSubscriber(
        "agy-2",
        {
          enqueue(chunk) {
            rawBuffer += decoder.decode(chunk, { stream: true });
            let idx: number;
            while ((idx = rawBuffer.indexOf("\n\n")) >= 0) {
              const block = rawBuffer.slice(0, idx);
              rawBuffer = rawBuffer.slice(idx + 2);
              const eventLine = block.split("\n").find((l) => l.startsWith("event: "));
              const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
              if (eventLine === "event: chat" && dataLine) {
                receivedChats.push(JSON.parse(dataLine.slice("data: ".length)) as ChatResponse);
              }
            }
          },
          close() {},
        },
        ac.signal,
      );

      try {
        const waitForCount = async (n: number) => {
          const deadline = Date.now() + 2_000;
          while (receivedChats.length < n && Date.now() < deadline) {
            await Bun.sleep(20);
          }
        };
        await waitForCount(1);
        expect(receivedChats.length).toBeGreaterThanOrEqual(1);

        // Trigger 3 in-place prefix-shifting rewrites while PaneWatcher is polling
        let sseClientSnap: ChatResponse | null = mergeChatDelta(null, receivedChats[0]!);
        for (let step = 11; step <= 13; step++) {
          const prevCount = receivedChats.length;
          writeVersion(step);
          await waitForCount(prevCount + 1);
          const latest = receivedChats.at(-1)!;
          expect(latest.fresh).toBe(true);
          sseClientSnap = mergeChatDelta(sseClientSnap, latest);
          expect(sseClientSnap.entries.filter((e) => e.type === "text")).toHaveLength(1);
        }
      } finally {
        detach();
        hub.stopAll();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Repro 2 (generic jsonl / claude): in-place prefix rewrite forces fresh: true and avoids duplicate entries", async () => {
    const dir = makeTempDir("tunn-chat-repro2-claude-");
    try {
      const transcriptPath = join(dir, "session.jsonl");
      const writeClaudeVersion = (padLen: number) => {
        const lines = [
          {
            type: "user",
            uuid: "u1",
            timestamp: "2027-01-01T03:00:00Z",
            cwd: dir,
            message: { role: "user", content: `Hello ${"z".repeat(padLen)}` },
          },
          {
            type: "assistant",
            uuid: "a1",
            timestamp: "2027-01-01T03:00:01Z",
            cwd: dir,
            message: {
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [{ type: "text", text: "Single assistant reply." }],
            },
          },
        ];
        writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
      };

      writeClaudeVersion(0);
      const tab = makeTab("cl-1", {
        title: "claude",
        app: "claude",
        cwd: dir,
        foreground: { pid: 500, name: "claude", argv: ["claude"], cwd: dir },
      });
      const muxer: MuxerClientLike = {
        sockPath: "/tmp/repro2-cl.sock",
        async listTabs() {
          return { muxer: "fake", tabs: [tab] };
        },
        async getScreen() {
          return { id: tab.id, ansi: true, screen: "Single assistant reply.\n❯ " };
        },
        async sendInput() {
          return { ok: true };
        },
      };

      const claudeFixed = {
        ...claudeAgent,
        records: {
          ...claudeAgent.records!,
          of: async () => [transcriptPath],
        },
      };

      const service = new ChatService(muxer, {
        resolveAgent: () => ({
          info: { id: "claude", name: "Claude Code" },
          agent: claudeFixed,
        }),
      });

      const p1 = await service.pollPaneState("cl-1", {
        recordPath: null,
        after: null,
        mark: null,
        fileStamp: null,
      });
      let snap = mergeChatDelta(null, p1.chat);
      expect(snap.entries.filter((e) => e.type === "text")).toHaveLength(1);

      writeClaudeVersion(25);
      const p2 = await service.pollPaneState("cl-1", {
        recordPath: p1.recordPath,
        after: p1.chat.after,
        mark: p1.mark,
        fileStamp: p1.fileStamp,
      });
      expect(p2.chat.fresh).toBe(true);
      snap = mergeChatDelta(snap, p2.chat);
      expect(snap.entries.filter((e) => e.type === "text")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("no_agent send protection (server + Composer UI)", () => {
  it("POST /api/panes/:id/send on a plain terminal pane returns 409 code: no_agent with zero sendInput calls", async () => {
    const dir = makeTempDir("tunn-chat-no-agent-");
    const sockPath = join(dir, "daemon.sock");
    const inputs: MuxerInputRequest[] = [];

    const shellTab = makeTab("t-bash", {
      title: "bash",
      app: "",
      cwd: dir,
      foreground: { pid: 999, name: "bash", argv: ["-bash"], cwd: dir },
    });

    const fakeDaemon = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/ext/app/v1/muxer/tabs") {
          return Response.json({ muxer: "fake-mux", tabs: [shellTab] });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs/t-bash/screen") {
          return Response.json({ id: "t-bash", ansi: true, screen: "user@host:~$ " });
        }
        if (url.pathname === "/ext/app/v1/muxer/tabs/t-bash/input" && req.method === "POST") {
          inputs.push((await req.json()) as MuxerInputRequest);
          return Response.json({ ok: true });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    const srv = startServer({ port: 0, sockPath });
    try {
      const res = await fetch(`${srv.url}/api/panes/t-bash/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "rm -rf /tmp/oops" }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; code?: string };
      expect(body.code).toBe("no_agent");
      expect(body.error).toContain("No coding agent");
      expect(inputs).toHaveLength(0);

      // Direct ChatService.sendMessage also throws ChatServiceError(409, code: "no_agent")
      let caught: unknown = null;
      try {
        await srv.service.sendMessage("t-bash", "echo hi");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ChatServiceError);
      expect((caught as ChatServiceError).status).toBe(409);
      expect((caught as ChatServiceError).code).toBe("no_agent");
      expect(inputs).toHaveLength(0);
    } finally {
      srv.stop();
      fakeDaemon.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Composer disables textarea, file input, attach button, and send button with clear placeholder when noAgent is true", () => {
    const baseProps = {
      paneId: "t-bash",
      draft: "ls -la",
      status: "idle" as const,
      sending: false,
      actionBusy: false,
      sendError: null,
      onChangeDraft: () => {},
      onSend: () => {},
      onInterrupt: () => {},
    };

    const disabledHtml = renderToStaticMarkup(
      createElement(Composer, { ...baseProps, noAgent: true }),
    );
    expect(disabledHtml).toContain('placeholder="No coding agent detected in this pane…"');
    expect(disabledHtml).toMatch(/<textarea[^>]*disabled=""/);
    expect(disabledHtml).toMatch(/<input[^>]*type="file"[^>]*disabled=""/);
    expect(disabledHtml).toMatch(/<button[^>]*class="attach-btn"[^>]*disabled=""/);
    expect(disabledHtml).toMatch(/<button[^>]*class="circle-btn send"[^>]*disabled=""/);

    const enabledHtml = renderToStaticMarkup(
      createElement(Composer, { ...baseProps, noAgent: false }),
    );
    expect(enabledHtml).toContain('placeholder="Message agent…"');
    expect(enabledHtml).not.toMatch(/<textarea[^>]*disabled=""/);
    expect(enabledHtml).not.toMatch(/<button[^>]*class="attach-btn"[^>]*disabled=""/);
    expect(enabledHtml).not.toMatch(/<button[^>]*class="circle-btn send"[^>]*disabled=""/);
  });
});

describe("Desktop pane auto-recovery, offline state, and live SSE sidebar overlay", () => {
  it("resolveDesktopPaneAfterList handles disappeared active pane, empty list, initial auto-select, and offline safety", () => {
    const p1 = makePaneSummary("p1", { active: false });
    const p2 = makePaneSummary("p2", { active: true });
    const p3 = makePaneSummary("p3", { active: false });

    // Current pane disappeared -> switches to remaining active pane
    expect(resolveDesktopPaneAfterList("p-dead", [p1, p2], true)).toEqual({
      action: "select",
      paneId: "p2",
    });

    // Current pane disappeared with no active pane -> switches to first remaining pane
    expect(resolveDesktopPaneAfterList("p-dead", [p1, p3], true)).toEqual({
      action: "select",
      paneId: "p1",
    });

    // All panes closed -> clears to root
    expect(resolveDesktopPaneAfterList("p-dead", [], true)).toEqual({
      action: "clear",
    });

    // No pane selected yet & panes exist -> selects active or first
    expect(resolveDesktopPaneAfterList(null, [p1, p2], true)).toEqual({
      action: "select",
      paneId: "p2",
    });

    // Current pane still present -> keep
    expect(resolveDesktopPaneAfterList("p1", [p1, p2], true)).toEqual({
      action: "keep",
    });

    // No pane selected & empty list -> keep
    expect(resolveDesktopPaneAfterList(null, [], true)).toEqual({
      action: "keep",
    });

    // Daemon / server offline -> NEVER clear or switch route
    expect(resolveDesktopPaneAfterList("p1", [], false)).toEqual({
      action: "keep",
    });
    expect(resolveDesktopPaneAfterList(null, [p1], false)).toEqual({
      action: "keep",
    });
  });

  it("buildHashRootRoute clears pane segment while preserving hash query params", () => {
    expect(buildHashRootRoute("#/pane/p1?theme=dark&tabs=3")).toBe("#/?theme=dark&tabs=3");
    expect(buildHashRootRoute("#/pane/p1")).toBe("#/");
    expect(buildHashRootRoute("#/")).toBe("#/");
  });

  it("overlayLivePane / overlayLivePaneInList updates active pane sidebar fields immediately without altering siblings", () => {
    const p1 = makePaneSummary("p1", {
      status: "idle",
      status_msg: "Old note",
      title: "Old title",
      topic: undefined,
      agent: null,
    });
    const p2 = makePaneSummary("p2", { status: "done", title: "Sibling" });

    const liveP1 = makePaneSummary("p1", {
      status: "working",
      status_msg: undefined,
      title: "Running tests",
      topic: "Fix auth",
      agent: { id: "agy", name: "Antigravity" },
    });

    const overlaid = overlayLivePaneInList([p1, p2], liveP1);
    expect(overlaid[0]).toMatchObject({
      id: "p1",
      status: "working",
      status_msg: undefined,
      title: "Running tests",
      topic: "Fix auth",
      agent: { id: "agy", name: "Antigravity" },
    });
    // Sibling reference preserved
    expect(overlaid[1]).toBe(p2);
    expect(overlayLivePane(p1, null)).toBe(p1);
  });

  it("fetchPanesWithOfflineFallback transitions to offline on HTTP/network failure and recovers on next success", async () => {
    const initial: PanesResponse = {
      sock_connected: true,
      muxer: "tmux",
      panes: [makePaneSummary("p1", { active: true })],
    };

    // Non-OK HTTP with JSON error
    let state: PanesResponse | null = initial;
    state = await fetchPanesWithOfflineFallback(
      (async () =>
        new Response(JSON.stringify({ error: "Service restarting" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
      () => state,
    );
    expect(state.sock_connected).toBe(false);
    expect(state.error).toBe("Service restarting");
    expect(state.muxer).toBe("tmux");

    // Network throw
    state = await fetchPanesWithOfflineFallback(
      (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
      () => state,
    );
    expect(state.sock_connected).toBe(false);
    expect(state.error).toBe("Unable to reach tunn-sh-chat server");

    // Recovery on next successful /api/panes
    const recovered: PanesResponse = {
      sock_connected: true,
      muxer: "tmux",
      panes: [makePaneSummary("p1", { active: true, status: "working" })],
    };
    state = await fetchPanesWithOfflineFallback(
      (async () =>
        new Response(JSON.stringify(recovered), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
      () => state,
    );
    expect(state).toEqual(recovered);

    // Direct helper check when prev is null
    expect(buildOfflinePanesState(null, "offline")).toEqual({
      sock_connected: false,
      muxer: "",
      panes: [],
      error: "offline",
    });
  });

  it("App.tsx wires visibilitychange/online refresh, SSE 404 pane recovery, live SSE overlay, and noAgent Composer guard", () => {
    const appSrc = readFileSync(join(import.meta.dir, "..", "web", "src", "App.tsx"), "utf8");
    expect(appSrc).toContain('document.addEventListener("visibilitychange", onVisibilityChange)');
    expect(appSrc).toContain('window.addEventListener("online", onOnline)');
    expect(appSrc).toContain("resolveDesktopPaneAfterList(");
    expect(appSrc).toContain("overlayLivePane(");
    expect(appSrc).toContain("fetchPanesWithOfflineFallback(");
    expect(appSrc).toContain("const liveChat = chat && chat.pane.id === route.paneId ? chat : null;");
    expect(appSrc).toContain('liveChat?.from === "none" && liveChat.reason === "no_agent"');
    expect(appSrc).toContain("noAgent={!paneHasAgent}");
  });
});
