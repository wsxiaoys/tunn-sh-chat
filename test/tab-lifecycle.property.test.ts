import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import type { HarnessInfo, PaneStatus, PaneSummary } from "../src/types.ts";
import { BoundedLruCache } from "../web/src/pane-cache.ts";
import type { PendingMessage } from "../web/src/pending-messages.ts";
import {
  buildCreatePaneRequest,
  canManageDesktopTabs,
  collectRecentDirectories,
  expandTildePath,
  filterOutPanePendingMessages,
  formatCloseConfirmCopy,
  formatTildePath,
  purgePaneImperativeState,
  requiresCloseConfirmation,
  resolveDefaultHarnessId,
  resolveNewPaneId,
  resolveSelectedHarnessId,
  resolvePostCloseTarget,
  resolveWorkspaceNewTabTarget,
  shouldIgnorePaneSseError,
} from "../web/src/tab-lifecycle.ts";

const SEED = 668_007;
const NUM_RUNS = 150;

const paneIdArb = fc.stringMatching(/^p[a-z0-9_-]{1,8}$/);
const segmentArb = fc.stringMatching(/^[a-zA-Z0-9._-]{1,10}$/);
const statusArb: fc.Arbitrary<PaneStatus> = fc.constantFrom(
  "working",
  "blocked",
  "error",
  "done",
  "idle",
);

const paneSummaryArb: fc.Arbitrary<PaneSummary> = fc.record({
  id: paneIdArb,
  title: fc.string({ maxLength: 16 }),
  app: fc.constantFrom("agy", "claude", "codex", "zsh"),
  workspace: fc.constantFrom("", "ws-1", "ws-2"),
  workspace_label: fc.constantFrom("", "main", "dev"),
  cwd: fc.oneof(
    fc.constant(""),
    fc.constant("/"),
    fc.constant("///"),
    fc.array(segmentArb, { minLength: 1, maxLength: 3 }).map((parts) => `/${parts.join("/")}`),
  ),
  cwd_label: fc.constant("repo"),
  active: fc.boolean(),
  agent: fc.option(
    fc.constantFrom(
      { id: "agy", name: "Antigravity" },
      { id: "claude", name: "Claude Code" },
      { id: "codex", name: "Codex" },
    ),
    { nil: null },
  ),
  status: statusArb,
  has_transcript: fc.boolean(),
});

const uniquePanesArb = fc.uniqueArray(paneSummaryArb, {
  selector: (p) => p.id,
  maxLength: 10,
});

describe("tab-lifecycle property invariants", () => {
  it("formatTildePath and expandTildePath round-trip inside home and never corrupt sibling prefixes", () => {
    const homeArb = fc
      .array(segmentArb, { minLength: 1, maxLength: 2 })
      .map((parts) => `/${parts.join("/")}`);
    const relArb = fc.array(segmentArb, { minLength: 1, maxLength: 3 }).map((parts) => parts.join("/"));

    fc.assert(
      fc.property(homeArb, relArb, segmentArb, (home, rel, siblingSuffix) => {
        // Exact home round-trip
        expect(formatTildePath(home, home)).toBe("~");
        expect(expandTildePath("~", home)).toBe(home);

        // Descendant path round-trip
        const inside = `${home}/${rel}`;
        const formatted = formatTildePath(inside, home);
        expect(formatted).toBe(`~/${rel}`);
        expect(expandTildePath(formatted, home)).toBe(inside);

        // Sibling directory sharing string prefix (e.g. /home/user2 vs /home/user) must NOT become ~
        const sibling = `${home}${siblingSuffix}/${rel}`;
        expect(formatTildePath(sibling, home)).toBe(sibling);
        expect(expandTildePath(sibling, home)).toBe(sibling);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("collectRecentDirectories deduplicates cwds, respects positive limits, and prioritizes active pane", () => {
    fc.assert(
      fc.property(
        uniquePanesArb,
        fc.option(paneIdArb, { nil: null }),
        fc.integer({ min: 0, max: 10 }),
        (panes, activeId, limit) => {
          const home = "/home/dev";
          const dirs = collectRecentDirectories(panes, home, activeId, limit);

          expect(dirs.length).toBeLessThanOrEqual(limit);
          const cwds = dirs.map((d) => d.cwd);
          expect(new Set(cwds).size).toBe(cwds.length);

          for (const d of dirs) {
            expect(d.cwd.length).toBeGreaterThan(0);
            expect(d.label).toBe(formatTildePath(d.cwd, home));
          }

          const activePane = panes.find((p) => p.id === activeId);
          if (limit > 0 && activePane && activePane.cwd.trim().length > 0) {
            const trimmed = activePane.cwd.trim();
            const expectedCwd = /^\/+$/.test(trimmed) ? "/" : trimmed.replace(/\/+$/, "");
            expect(dirs[0]?.cwd).toBe(expectedCwd);
          }
        },
      ),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("resolvePostCloseTarget never selects closedPaneId, always returns an existing pane on select, and honors fallbackId", () => {
    fc.assert(
      fc.property(
        uniquePanesArb,
        paneIdArb,
        fc.option(paneIdArb, { nil: null }),
        fc.option(paneIdArb, { nil: null }),
        fc.array(paneIdArb, { maxLength: 10 }),
        (nextPanes, closedPaneId, activePaneId, fallbackId, previousOrderedIds) => {
          const decision = resolvePostCloseTarget({
            closedPaneId,
            activePaneId,
            fallbackId,
            previousOrderedIds,
            nextPanes,
          });

          if (activePaneId !== closedPaneId) {
            expect(decision).toEqual({ action: "keep" });
            return;
          }

          const remaining = nextPanes.filter((p) => p.id !== closedPaneId);
          if (remaining.length === 0) {
            expect(decision).toEqual({ action: "clear" });
            return;
          }

          expect(decision.action).toBe("select");
          if (decision.action === "select") {
            expect(decision.paneId).not.toBe(closedPaneId);
            const remainingIds = new Set(remaining.map((p) => p.id));
            expect(remainingIds.has(decision.paneId)).toBe(true);

            const cleanFallback = fallbackId?.trim() ?? "";
            if (cleanFallback && remainingIds.has(cleanFallback)) {
              expect(decision.paneId).toBe(cleanFallback);
            }
          }
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });

  it("resolveNewPaneId prefers explicit createdId and otherwise selects a newly appeared pane", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("", "   ", "new-direct-id"),
        fc.array(paneIdArb, { maxLength: 8 }),
        uniquePanesArb,
        (createdId, prevIds, nextPanes) => {
          const prevSet = new Set(prevIds);
          const resolved = resolveNewPaneId({
            createdId,
            previousPaneIds: prevSet,
            nextPanes,
          });

          if (createdId.trim()) {
            expect(resolved).toBe(createdId.trim());
            return;
          }

          const appeared = nextPanes.filter((p) => !prevSet.has(p.id));
          if (appeared.length === 0) {
            expect(resolved).toBeNull();
          } else {
            expect(resolved).not.toBeNull();
            expect(appeared.some((p) => p.id === resolved)).toBe(true);
            const activeAppeared = appeared.find((p) => p.active);
            if (activeAppeared) {
              expect(resolved).toBe(activeAppeared.id);
            }
          }
        },
      ),
      { seed: SEED + 3, numRuns: NUM_RUNS },
    );
  });

  it("resolveDefaultHarnessId returns empty string iff harnesses is empty, else an installed harness id", () => {
    const harnessArb: fc.Arbitrary<HarnessInfo> = fc.constantFrom(
      { id: "antigravity", label: "Antigravity" },
      { id: "agy", label: "Antigravity" },
      { id: "claude-code", label: "Claude Code" },
      { id: "claude", label: "Claude Code" },
      { id: "codex", label: "Codex" },
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(harnessArb, { selector: (h) => h.id, maxLength: 5 }),
        fc.option(paneSummaryArb, { nil: null }),
        (harnesses, activePane) => {
          const id = resolveDefaultHarnessId(harnesses, activePane);
          if (harnesses.length === 0) {
            expect(id).toBe("");
          } else {
            expect(harnesses.some((h) => h.id === id)).toBe(true);
          }

          for (const candidate of ["", "   ", "nonexistent", harnesses[0]?.id ?? ""]) {
            const selected = resolveSelectedHarnessId(candidate, harnesses, activePane);
            if (harnesses.length === 0) {
              expect(selected).toBe("");
            } else {
              expect(harnesses.some((h) => h.id === selected)).toBe(true);
              if (candidate.trim() && harnesses.some((h) => h.id === candidate.trim())) {
                expect(selected).toBe(candidate.trim());
              }
            }
          }
        },
      ),
      { seed: SEED + 4, numRuns: NUM_RUNS },
    );
  });

  it("purgePaneImperativeState removes only the closed pane state, tolerates storage failures, and is idempotent", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(paneIdArb, { minLength: 2, maxLength: 6 }),
        fc.boolean(),
        (paneIds, storageThrows) => {
          const targetId = paneIds[0]!;
          const others = paneIds.slice(1);

          const draftsMemory = new Map<string, string>();
          const storageMap = new Map<string, string>();
          const chatCache = new BoundedLruCache<string, string>(32);
          const commandsCache = new BoundedLruCache<string, string>(32);
          const modelsCache = new BoundedLruCache<string, string>(32);
          const clearedAttachments: string[] = [];

          for (const id of paneIds) {
            draftsMemory.set(id, `draft-${id}`);
            storageMap.set(`draft:${id}`, `stored-${id}`);
            chatCache.set(id, `chat-${id}`);
            commandsCache.set(`${id}:agy`, `cmd-${id}`);
            commandsCache.set(`${id}:`, `cmd-empty-${id}`);
            modelsCache.set(`${id}:agy`, `mod-${id}`);
          }

          const targets = {
            draftsMemory,
            storage: {
              removeItem(k: string) {
                if (storageThrows) throw new Error("quota");
                storageMap.delete(k);
              },
            },
            draftStoragePrefix: "draft:",
            chatCache,
            commandsCache,
            modelsCache,
            clearAttachments: (id: string) => clearedAttachments.push(id),
          };

          purgePaneImperativeState(targetId, targets);

          // Target pane state completely removed
          expect(draftsMemory.has(targetId)).toBe(false);
          if (!storageThrows) expect(storageMap.has(`draft:${targetId}`)).toBe(false);
          expect(chatCache.has(targetId)).toBe(false);
          expect(commandsCache.has(`${targetId}:agy`)).toBe(false);
          expect(commandsCache.has(`${targetId}:`)).toBe(false);
          expect(modelsCache.has(`${targetId}:agy`)).toBe(false);
          expect(clearedAttachments).toEqual([targetId]);

          // Every other pane state is completely untouched
          for (const other of others) {
            expect(draftsMemory.get(other)).toBe(`draft-${other}`);
            expect(storageMap.get(`draft:${other}`)).toBe(`stored-${other}`);
            expect(chatCache.peek(other)).toBe(`chat-${other}`);
            expect(commandsCache.peek(`${other}:agy`)).toBe(`cmd-${other}`);
            expect(modelsCache.peek(`${other}:agy`)).toBe(`mod-${other}`);
          }

          // Second purge is idempotent
          const snapshotBeforeSecond = {
            drafts: [...draftsMemory.entries()],
            chats: [...chatCache.keys()],
            cmds: [...commandsCache.keys()],
            models: [...modelsCache.keys()],
          };
          purgePaneImperativeState(targetId, targets);
          expect([...draftsMemory.entries()]).toEqual(snapshotBeforeSecond.drafts);
          expect([...chatCache.keys()]).toEqual(snapshotBeforeSecond.chats);
          expect([...commandsCache.keys()]).toEqual(snapshotBeforeSecond.cmds);
          expect([...modelsCache.keys()]).toEqual(snapshotBeforeSecond.models);
        },
      ),
      { seed: SEED + 5, numRuns: NUM_RUNS },
    );
  });

  it("buildCreatePaneRequest, filterOutPanePendingMessages, and lifecycle predicates maintain clean invariants", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 20 }),
        fc.constantFrom("", "   ", "agy", "claude"),
        fc.string({ maxLength: 20 }),
        fc.string({ maxLength: 20 }),
        uniquePanesArb,
        fc.option(paneIdArb, { nil: null }),
        statusArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (cwdInput, harness, prompt, workspaceInput, panes, activeId, status, embed, sockConnected, unsupported) => {
          const targetWs = resolveWorkspaceNewTabTarget("Dev", panes, activeId);
          const activePane = panes[0] ?? null;
          const req = buildCreatePaneRequest({
            cwdInput,
            home: "/home/dev",
            harness,
            prompt,
            activePane,
            targetWorkspace: targetWs,
            workspaceInput,
          });

          // Non-empty workspaceInput always overrides targetWorkspace and activePane workspace
          const trimmedWsInput = workspaceInput.trim();
          const fallbackWs =
            targetWs.workspace.trim() ||
            (targetWs.referencePane ?? activePane)?.workspace.trim() ||
            "";
          const expectedWs = trimmedWsInput || fallbackWs;
          if (expectedWs) {
            expect(req.workspace).toBe(expectedWs);
          } else {
            expect(req.workspace).toBeUndefined();
          }

          // Empty/whitespace harness (no harness available) must never attach prompt or harness
          if (!harness.trim()) {
            expect(req.harness).toBeUndefined();
            expect(req.prompt).toBeUndefined();
          } else {
            expect(req.harness).toBe(harness.trim());
            if (prompt.trim()) expect(req.prompt).toBe(prompt.trim());
            else expect(req.prompt).toBeUndefined();
          }

          // Two-step close confirmation is always required regardless of pane status
          expect(requiresCloseConfirmation(status)).toBe(true);

          // Inline confirmation copy matches pane status
          const copy = formatCloseConfirmCopy(status);
          if (status === "blocked") {
            expect(copy).toEqual({
              prompt: "Waiting for input — close tab?",
              confirmLabel: "Close anyway",
            });
          } else if (status === "working") {
            expect(copy).toEqual({
              prompt: "Agent is working — close tab?",
              confirmLabel: "Close anyway",
            });
          } else {
            expect(copy).toEqual({
              prompt: "Close this tab?",
              confirmLabel: "Close",
            });
          }

          // Desktop tab management gated on !embed && sock_connected && can_manage_tabs && !unsupported
          expect(
            canManageDesktopTabs({
              embed,
              panesState: {
                sock_connected: sockConnected,
                muxer: "tmux",
                can_manage_tabs: true,
                panes,
              },
              unsupported,
            }),
          ).toBe(!embed && sockConnected && !unsupported);

          // SSE 404 ignore only when status === 404 and pane matches closingPaneId
          expect(
            shouldIgnorePaneSseError({
              status: 404,
              paneId: "p1",
              closingPaneId: activeId,
            }),
          ).toBe(activeId === "p1");
        },
      ),
      { seed: SEED + 6, numRuns: NUM_RUNS },
    );

    // filterOutPanePendingMessages isolation & idempotence
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.stringMatching(/^m[0-9]{1,3}$/),
            paneId: fc.constantFrom("p1", "p2", "p3"),
            text: fc.string({ maxLength: 12 }),
            sentAt: fc.nat({ max: 1000 }),
            baselineUserCount: fc.nat({ max: 5 }),
            state: fc.constantFrom("sending" as const, "queued" as const, "failed" as const),
          }),
          { maxLength: 15 },
        ),
        fc.constantFrom("p1", "p2", "p3", "p4"),
        (messages: PendingMessage[], removePaneId) => {
          const filtered = filterOutPanePendingMessages(messages, removePaneId);
          expect(filtered.some((m) => m.paneId === removePaneId)).toBe(false);
          expect(filtered).toEqual(messages.filter((m) => m.paneId !== removePaneId));
          if (!messages.some((m) => m.paneId === removePaneId)) {
            expect(filtered).toBe(messages);
          }
          expect(filterOutPanePendingMessages(filtered, removePaneId)).toBe(filtered);
        },
      ),
      { seed: SEED + 7, numRuns: NUM_RUNS },
    );
  });
});
