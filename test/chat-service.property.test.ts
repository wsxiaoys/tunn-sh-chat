import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  conversationIdFromPath,
  type DeriveStatusContext,
  deriveStatus,
  FRESH_SUBMIT_GRACE_MS,
} from "../src/chat-service.ts";
import type { MuxerTab } from "../src/muxer-client.ts";
import type { PaneStatus } from "../src/types.ts";
import type { Agent } from "../vendor/ovis/packages/agents/agent.ts";
import { agentOf } from "../vendor/ovis/packages/agents/index.ts";

const SEED = 668_003;
const NUM_RUNS = 150;

const VALID_STATUSES = new Set<PaneStatus>(["working", "blocked", "error", "done", "idle"]);

const pathSegmentArb = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,16}$/);
const daySegmentArb = fc.stringMatching(/^202[5-9]-[01][0-9]-[0-3][0-9]$/);
const sepArb = fc.constantFrom("/", "\\");

function makeTab(overrides: Partial<MuxerTab> = {}): MuxerTab {
  return {
    id: "pane-1",
    title: "agent",
    app: "agy",
    workspace: "ws-1",
    workspace_label: "ws",
    cwd: "/repo",
    cwd_label: "repo",
    active: true,
    ...overrides,
  };
}

describe("chat-service conversationIdFromPath property invariants", () => {
  it("is stable across repeated calls, slash-normalized, and never throws on arbitrary paths", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (rawPath) => {
        const id1 = conversationIdFromPath(rawPath);
        const id2 = conversationIdFromPath(rawPath);
        expect(typeof id1).toBe("string");
        expect(id1).toBe(id2);

        // Replacing backslashes with forward slashes produces the exact same ID
        expect(conversationIdFromPath(rawPath.replaceAll("\\", "/"))).toBe(id1);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("distinguishes distinct agy sessions under <id>/.system_generated/logs/transcript_full.jsonl", () => {
    fc.assert(
      fc.property(pathSegmentArb, pathSegmentArb, sepArb, (a, b, sep) => {
        fc.pre(a !== b);
        const pA = ["", "home", "dev", ".gemini", "brain", a, ".system_generated", "logs", "transcript_full.jsonl"].join(sep);
        const pB = ["", "home", "dev", ".gemini", "brain", b, ".system_generated", "logs", "transcript_full.jsonl"].join(sep);
        const idA = conversationIdFromPath(pA);
        const idB = conversationIdFromPath(pB);
        expect(idA).toBe(a);
        expect(idB).toBe(b);
        expect(idA).not.toBe(idB);
      }),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("distinguishes distinct kimi sessions & agents under <session>/agents/<agent>/wire.jsonl", () => {
    fc.assert(
      fc.property(
        pathSegmentArb,
        pathSegmentArb,
        pathSegmentArb,
        pathSegmentArb,
        (s1, a1, s2, a2) => {
          fc.pre(s1 !== s2 || a1 !== a2);
          const p1 = `/home/dev/.kimi/sessions/proj/${s1}/agents/${a1}/wire.jsonl`;
          const p2 = `/home/dev/.kimi/sessions/proj/${s2}/agents/${a2}/wire.jsonl`;
          expect(conversationIdFromPath(p1)).not.toBe(conversationIdFromPath(p2));
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });

  it("distinguishes distinct grok sessions under sessions/<group>/<id>/updates.jsonl and fallback <id>/updates.jsonl", () => {
    fc.assert(
      fc.property(
        pathSegmentArb,
        pathSegmentArb,
        pathSegmentArb,
        pathSegmentArb,
        (g1, i1, g2, i2) => {
          fc.pre(g1 !== g2 || i1 !== i2);
          const p1 = `/home/dev/.grok/sessions/${g1}/${i1}/updates.jsonl`;
          const p2 = `/home/dev/.grok/sessions/${g2}/${i2}/updates.jsonl`;
          expect(conversationIdFromPath(p1)).not.toBe(conversationIdFromPath(p2));
        },
      ),
      { seed: SEED + 3, numRuns: NUM_RUNS },
    );

    fc.assert(
      fc.property(pathSegmentArb, pathSegmentArb, (d1, d2) => {
        fc.pre(d1 !== d2);
        const p1 = `/tmp/${d1}/updates.jsonl`;
        const p2 = `/tmp/${d2}/updates.jsonl`;
        expect(conversationIdFromPath(p1)).not.toBe(conversationIdFromPath(p2));
      }),
      { seed: SEED + 4, numRuns: NUM_RUNS },
    );
  });

  it("distinguishes distinct muse main sessions and subagent sessions under session.jsonl", () => {
    fc.assert(
      fc.property(
        daySegmentArb,
        pathSegmentArb,
        daySegmentArb,
        pathSegmentArb,
        (day1, id1, day2, id2) => {
          fc.pre(day1 !== day2 || id1 !== id2);
          const p1 = `/home/dev/.muse/sessions/${day1}/${id1}/session.jsonl`;
          const p2 = `/home/dev/.muse/sessions/${day2}/${id2}/session.jsonl`;
          expect(conversationIdFromPath(p1)).not.toBe(conversationIdFromPath(p2));
        },
      ),
      { seed: SEED + 5, numRuns: NUM_RUNS },
    );

    fc.assert(
      fc.property(pathSegmentArb, pathSegmentArb, (child1, child2) => {
        fc.pre(child1 !== child2);
        const p1 = `/home/dev/.muse/sessions/2027-01-01/parent/subagent/${child1}/session.jsonl`;
        const p2 = `/home/dev/.muse/sessions/2027-01-01/parent/subagent/${child2}/session.jsonl`;
        expect(conversationIdFromPath(p1)).not.toBe(conversationIdFromPath(p2));
      }),
      { seed: SEED + 6, numRuns: NUM_RUNS },
    );
  });

  it("distinguishes distinct devin composite sessions under sessions.db#<conv>/<helper>", () => {
    fc.assert(
      fc.property(
        pathSegmentArb,
        pathSegmentArb,
        pathSegmentArb,
        pathSegmentArb,
        (c1, h1, c2, h2) => {
          fc.pre(c1 !== c2 || h1 !== h2);
          const p1 = `/home/dev/.devin/cli/sessions.db#${c1}/${h1}`;
          const p2 = `/home/dev/.devin/cli/sessions.db#${c2}/${h2}`;
          expect(conversationIdFromPath(p1)).not.toBe(conversationIdFromPath(p2));
        },
      ),
      { seed: SEED + 7, numRuns: NUM_RUNS },
    );
  });
});

describe("chat-service deriveStatus property invariants", () => {
  const rawTabStateArb = fc.option(
    fc.constantFrom(
      "working",
      "running",
      "busy",
      "blocked",
      "waiting",
      "asks",
      "approval",
      "error",
      "failed",
      "done",
      "completed",
      "idle",
      "ready",
      "unknown-weird-state",
      "",
    ),
    { nil: undefined },
  );

  const workActivityArb: fc.Arbitrary<DeriveStatusContext["workActivity"]> = fc.option(
    fc.record({
      type: fc.constant("activity" as const),
      working: fc.boolean(),
      at: fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: null }),
      failed: fc.option(fc.boolean(), { nil: undefined }),
      prompt: fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: null }),
    }),
    { nil: undefined },
  );

  const realAgents = [
    undefined,
    agentOf("agy"),
    agentOf("claude"),
    agentOf("codex"),
    agentOf("kimi"),
    agentOf("grok"),
    agentOf("muse"),
  ];

  const throwingAgent: Agent = {
    id: "throwing-test-agent",
    name: "Throwing Test Agent",
    activity() {
      throw new Error("boom activity");
    },
    turn() {
      throw new Error("boom turn");
    },
    fails() {
      throw new Error("boom fails");
    },
    leaves() {
      throw new Error("boom leaves");
    },
    background: {
      shown() {
        throw new Error("boom bg");
      },
    },
  };

  it("always returns a valid PaneStatus and never crashes across arbitrary combinations and real/throwing agents", () => {
    fc.assert(
      fc.property(
        rawTabStateArb,
        fc.string({ maxLength: 40 }),
        fc.constantFrom(...realAgents, throwingAgent),
        fc.boolean(),
        workActivityArb,
        fc.constantFrom(true, false, null, undefined),
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: undefined }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
        (
          tabState,
          title,
          agent,
          hasQuestion,
          workActivity,
          recordInTurn,
          hasCompletedAssistantEntry,
          sentAt,
          nowMs,
          screen,
        ) => {
          const tab = makeTab({
            title,
            status: tabState !== undefined ? { state: tabState } : undefined,
          });
          const status = deriveStatus(tab, agent, {
            screen,
            hasQuestion,
            workActivity,
            recordInTurn,
            hasCompletedAssistantEntry,
            sentAt,
            nowMs,
          });
          expect(VALID_STATUSES.has(status)).toBe(true);
        },
      ),
      { seed: SEED + 8, numRuns: 200 },
    );
  });

  it("enforces strict precedence: hasQuestion > runtime blocked/error > workActivity > recordInTurn", () => {
    fc.assert(
      fc.property(
        rawTabStateArb,
        workActivityArb,
        fc.constantFrom(true, false, null, undefined),
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: undefined }),
        fc.integer({ min: 0, max: 100_000 }),
        (tabState, workActivity, recordInTurn, hasCompletedAssistantEntry, sentAt, nowMs) => {
          const tab = makeTab({
            status: tabState !== undefined ? { state: tabState } : undefined,
          });

          // 1. hasQuestion ALWAYS yields "blocked"
          expect(
            deriveStatus(tab, undefined, {
              hasQuestion: true,
              workActivity,
              recordInTurn,
              hasCompletedAssistantEntry,
              sentAt,
              nowMs,
            }),
          ).toBe("blocked");

          // 2. Runtime blocked/error states always beat workActivity/recordInTurn when !hasQuestion
          if (tabState && ["blocked", "waiting", "asks", "approval"].includes(tabState)) {
            expect(
              deriveStatus(tab, undefined, {
                hasQuestion: false,
                workActivity,
                recordInTurn,
                hasCompletedAssistantEntry,
                sentAt,
                nowMs,
              }),
            ).toBe("blocked");
            return;
          }
          if (tabState && ["error", "failed"].includes(tabState)) {
            expect(
              deriveStatus(tab, undefined, {
                hasQuestion: false,
                workActivity,
                recordInTurn,
                hasCompletedAssistantEntry,
                sentAt,
                nowMs,
              }),
            ).toBe("error");
            return;
          }

          const isWorkingTab = tabState !== undefined && ["working", "running", "busy"].includes(tabState);
          const isDoneTab = tabState !== undefined && ["done", "completed"].includes(tabState);
          const expectedRest: PaneStatus = hasCompletedAssistantEntry || isDoneTab ? "done" : "idle";

          // 3. workActivity precedence (with no screen overrides)
          if (workActivity) {
            const res = deriveStatus(tab, undefined, {
              hasQuestion: false,
              workActivity,
              recordInTurn,
              hasCompletedAssistantEntry,
              sentAt,
              nowMs,
            });
            const inSubmitGrace =
              isWorkingTab &&
              !workActivity.working &&
              sentAt !== undefined &&
              nowMs - sentAt >= 0 &&
              nowMs - sentAt < FRESH_SUBMIT_GRACE_MS &&
              (workActivity.at === null || sentAt > workActivity.at);

            if (inSubmitGrace) {
              expect(res).toBe("working");
            } else if (workActivity.failed === true) {
              expect(res).toBe("error");
            } else if (workActivity.working === false) {
              expect(res).toBe(expectedRest);
            } else {
              expect(res).toBe("working");
            }
            return;
          }

          // 4. recordInTurn === false suppresses stale working tab outside submit grace
          const res = deriveStatus(tab, undefined, {
            hasQuestion: false,
            recordInTurn,
            hasCompletedAssistantEntry,
            sentAt,
            nowMs,
          });
          const inSubmitGrace =
            isWorkingTab &&
            sentAt !== undefined &&
            nowMs - sentAt >= 0 &&
            nowMs - sentAt < FRESH_SUBMIT_GRACE_MS;

          if (isWorkingTab && !inSubmitGrace && recordInTurn === false) {
            expect(res).toBe(expectedRest);
          } else if (isWorkingTab) {
            expect(res).toBe("working");
          }
        },
      ),
      { seed: SEED + 9, numRuns: 200 },
    );
  });
});
