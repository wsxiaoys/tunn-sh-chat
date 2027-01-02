import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatGoal, ChatPage, ChatPlan, ChatTask } from "../src/types.ts";
import {
  Composer,
  computePopoverMaxHeight,
  GOING_POPOVER_MAX_HEIGHT_PX,
} from "../web/src/Composer.tsx";
import {
  buildGoingChipModel,
  classifyPlanStepState,
  formatPageDisplayUrl,
  GoingChips,
  GoingPopoverContent,
  isTaskRunning,
  PagesPopoverContent,
  partitionTasks,
  shouldDefaultEndedOpen,
  summarizePlan,
} from "../web/src/Going.tsx";
import { resolveLiveSubagentTask, SubagentViewContent } from "../web/src/SubagentView.tsx";

const NOW = 1_750_000_100_000;

function makeTask(
  overrides: Partial<ChatTask> & Pick<ChatTask, "id" | "title" | "state">,
): ChatTask {
  return {
    began: NOW - 30_000,
    ended: overrides.state === "runs" ? null : NOW - 5_000,
    ...overrides,
  };
}

describe("isTaskRunning & partitionTasks", () => {
  it("treats state=runs and state=unknown with ended=null as running, and groups all others into ended", () => {
    const runningCmd = makeTask({ id: "r1", title: "bun test", state: "runs", kind: "command" });
    const unknownOpen = makeTask({
      id: "r2",
      title: "Mystery task",
      state: "unknown",
      ended: null,
      kind: "workflow",
    });
    const unknownEnded = makeTask({
      id: "e1",
      title: "Old unknown",
      state: "unknown",
      ended: NOW - 2_000,
      kind: "command",
    });
    const doneSub = makeTask({
      id: "e2",
      title: "Codebase Explorer",
      state: "done",
      kind: "helper",
      talks: true,
    });
    const failedSub = makeTask({
      id: "e3",
      title: "Migration Audit",
      state: "failed",
      kind: "helper",
      talks: true,
    });
    const lostMon = makeTask({ id: "e4", title: "CI Watch", state: "lost", kind: "monitor" });
    const cancelledCmd = makeTask({
      id: "e5",
      title: "Aborted build",
      state: "cancelled",
      kind: "command",
    });

    expect(isTaskRunning(runningCmd)).toBe(true);
    expect(isTaskRunning(unknownOpen)).toBe(true);
    expect(isTaskRunning(unknownEnded)).toBe(false);
    expect(isTaskRunning(doneSub)).toBe(false);
    expect(isTaskRunning(failedSub)).toBe(false);
    expect(isTaskRunning(lostMon)).toBe(false);
    expect(isTaskRunning(cancelledCmd)).toBe(false);

    const partitioned = partitionTasks([
      doneSub,
      runningCmd,
      failedSub,
      unknownOpen,
      lostMon,
      cancelledCmd,
      unknownEnded,
    ]);

    expect(partitioned.running).toEqual([runningCmd, unknownOpen]);
    expect(partitioned.ended).toEqual([doneSub, failedSub, lostMon, cancelledCmd, unknownEnded]);
    expect(partitioned.failedCount).toBe(2);
  });
});

describe("shouldDefaultEndedOpen", () => {
  it("returns true only when ended tasks exist with no running tasks, no plan steps, and no goal", () => {
    expect(
      shouldDefaultEndedOpen({
        runningCount: 0,
        planStepCount: 0,
        hasGoal: false,
        endedCount: 2,
      }),
    ).toBe(true);

    expect(
      shouldDefaultEndedOpen({
        runningCount: 1,
        planStepCount: 0,
        hasGoal: false,
        endedCount: 2,
      }),
    ).toBe(false);

    expect(
      shouldDefaultEndedOpen({
        runningCount: 0,
        planStepCount: 3,
        hasGoal: false,
        endedCount: 2,
      }),
    ).toBe(false);

    expect(
      shouldDefaultEndedOpen({
        runningCount: 0,
        planStepCount: 0,
        hasGoal: true,
        endedCount: 2,
      }),
    ).toBe(false);

    expect(
      shouldDefaultEndedOpen({
        runningCount: 0,
        planStepCount: 0,
        hasGoal: false,
        endedCount: 0,
      }),
    ).toBe(false);
  });
});

describe("GoingChips & buildGoingChipModel", () => {
  it("hides completely when goal, plan, tasks, and pages are all empty", () => {
    const model = buildGoingChipModel({
      goal: { text: "   ", state: "active" },
      plan: { steps: [] },
      tasks: [],
    });
    expect(model.visible).toBe(false);

    const html = renderToStaticMarkup(
      React.createElement(GoingChips, {
        goal: null,
        plan: null,
        tasks: [],
        pages: [],
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(html).toBe("");
  });

  it("renders plan-only chip with active emphasis when incomplete and muted ghost when all done", () => {
    const activePlan: ChatPlan = {
      steps: [
        { title: "Audit code", state: "done" },
        { title: "Implement Going", state: "now" },
        { title: "Run QA", state: "pending" },
      ],
    };
    const activeHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        plan: activePlan,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(activeHtml).toContain("going-chip is-active");
    expect(activeHtml).toContain("Plan </span>1/3");
    expect(activeHtml).toContain("· Implement Going");
    expect(activeHtml).not.toContain("going-chip-divider");

    const donePlan: ChatPlan = {
      steps: [
        { title: "Audit code", state: "done" },
        { title: "Implement Going", state: "completed" },
      ],
    };
    const doneHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        plan: donePlan,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(doneHtml).toContain('class="going-chip"');
    expect(doneHtml).not.toContain("is-active");
    expect(doneHtml).toContain("Plan </span>2/2");
  });

  it("renders running-tasks-only chip with working pulse dot and count", () => {
    const html = renderToStaticMarkup(
      React.createElement(GoingChips, {
        tasks: [
          makeTask({ id: "r1", title: "Build", state: "runs", kind: "command" }),
          makeTask({ id: "r2", title: "Researcher", state: "runs", kind: "helper", talks: true }),
        ],
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(html).toContain("going-chip is-active is-working");
    expect(html).toContain('class="dot dot-behind"');
    expect(html).toContain('2<span class="going-chip-word"> running</span>');
  });

  it("renders muted Background chip when only ended tasks exist so finished subagents remain discoverable", () => {
    const html = renderToStaticMarkup(
      React.createElement(GoingChips, {
        tasks: [
          makeTask({ id: "h1", title: "Codebase Explorer", state: "done", kind: "helper", talks: true }),
          makeTask({ id: "c1", title: "Failed lint", state: "failed", kind: "command" }),
        ],
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(html).toContain('class="going-chip"');
    expect(html).not.toContain("is-active");
    expect(html).toContain("Background");
    expect(html).toContain("2 ended, 1 failed");
  });

  it("renders plan + running tasks combined with vertical divider and compact running count", () => {
    const html = renderToStaticMarkup(
      React.createElement(GoingChips, {
        plan: {
          steps: [
            { title: "Step 1", state: "done" },
            { title: "Step 2", state: "active" },
          ],
        },
        tasks: [
          makeTask({ id: "r1", title: "Worker A", state: "runs", kind: "helper", talks: true }),
          makeTask({ id: "r2", title: "Worker B", state: "runs", kind: "command" }),
        ],
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(html).toContain("going-chip is-active is-working");
    expect(html).toContain("going-chip-divider");
    expect(html).toContain("Plan </span>1/2");
    expect(html).toContain('<span class="going-chip-running">2</span>');
    expect(html).not.toContain("> running</span>");
  });

  it("renders goal-only chip with Goal label and semantic blocked/active/muted tones", () => {
    const activeGoal: ChatGoal = { text: "Ship release", state: "active" };
    const blockedGoal: ChatGoal = { text: "Needs credentials", state: "blocked" };
    const doneGoal: ChatGoal = { text: "All complete", state: "done" };

    const activeHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        goal: activeGoal,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(activeHtml).toContain("going-chip is-active");
    expect(activeHtml).toContain(">Goal<");

    const blockedHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        goal: blockedGoal,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(blockedHtml).toContain("going-chip is-blocked");
    expect(blockedHtml).toContain('aria-label="Goal (Blocked)"');

    const doneHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        goal: doneGoal,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(doneHtml).toContain('class="going-chip"');
    expect(doneHtml).not.toContain("is-active");
  });

  it("renders Pages chip alongside Going chip when pages are present", () => {
    const pages: ChatPage[] = [
      { url: "https://example.com/preview", title: "Preview App", at: NOW - 120_000 },
      { url: "https://docs.example.com/api", title: null, at: NOW - 60_000 },
    ];
    const html = renderToStaticMarkup(
      React.createElement(GoingChips, {
        pages,
        goingOpen: false,
        pagesOpen: true,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(html).toContain("going-pages-chip open");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="2 pages"');
    expect(html).toContain('2<span class="going-chip-word"> pages</span>');
  });
});

describe("GoingPopover SSR rendering", () => {
  it("renders Goal (with clickable links), Plan (progress bar & steps), Background running tasks, collapsed ended toggle with failed count, and Worked footer", () => {
    const html = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        nowMs: NOW,
        worked: 95_000,
        workedWhole: true,
        goal: {
          text: "Verify https://example.com/status and complete rollout",
          state: "blocked",
        },
        plan: {
          steps: [
            { title: "Prepare branch", state: "done" },
            { title: "Run tests", state: "now" },
            { title: "Publish release", state: "pending" },
          ],
        },
        tasks: [
          makeTask({
            id: "r1",
            title: "Code Reviewer",
            state: "runs",
            kind: "helper",
            talks: true,
            model: "claude-sonnet-4-6",
            tokens: 42_000,
            step: "Inspecting Going.tsx",
            began: NOW - 12_000,
          }),
          makeTask({
            id: "r2",
            title: "bun run build",
            state: "runs",
            kind: "command",
            began: NOW - 4_000,
          }),
          makeTask({
            id: "e1",
            title: "Finished Explorer",
            state: "done",
            kind: "helper",
            talks: true,
            began: NOW - 90_000,
            ended: NOW - 16_000,
          }),
          makeTask({
            id: "e2",
            title: "Broken Lint",
            state: "failed",
            kind: "command",
            began: NOW - 20_000,
            ended: NOW - 12_000,
          }),
        ],
        onInspectHelper: () => {},
      }),
    );

    expect(html).toContain('class="going-popover-body"');
    expect(html).toContain("going-goal-state state-blocked");
    expect(html).toContain(">Blocked<");
    expect(html).toContain(
      '<a href="https://example.com/status" target="_blank" rel="noopener noreferrer" class="auto-link">https://example.com/status</a>',
    );
    expect(html).toContain("1/3 done");
    expect(html).toContain("width:33%");
    expect(html).toContain("Prepare branch");
    expect(html).toContain("Run tests");
    expect(html).toContain("Publish release");
    expect(html).toContain('aria-label="Inspect subagent Code Reviewer"');
    expect(html).toContain("Running · 12s");
    expect(html).toContain("Subagent · claude-sonnet-4-6 · 42k tok");
    expect(html).toContain("Inspecting Going.tsx");
    expect(html).toContain("bun run build");
    expect(html).toContain("Running · 4s");
    expect(html).toContain("Command");
    expect(html).toContain('class="going-ended-toggle" aria-expanded="false"');
    expect(html).toContain("2 ended");
    expect(html).toContain("1 failed");
    expect(html).not.toContain("Finished Explorer");
    expect(html).toContain("Worked 1m 35s");
    expect(html).not.toContain("in recent turns");
  });

  it("auto-expands ended tasks when ONLY ended tasks exist and keeps finished talks:true subagents clickable", () => {
    const html = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        nowMs: NOW,
        worked: 15_000,
        workedWhole: false,
        tasks: [
          makeTask({
            id: "e1",
            title: "Finished Subagent",
            state: "done",
            kind: "helper",
            talks: true,
            model: "gemini-pro",
            tokens: 18_500,
            began: NOW - 80_000,
            ended: NOW - 6_000,
          }),
          makeTask({
            id: "e2",
            title: "Cancelled Shell",
            state: "cancelled",
            kind: "command",
            began: NOW - 20_000,
            ended: NOW - 15_000,
          }),
          makeTask({
            id: "e3",
            title: "Lost Monitor",
            state: "lost",
            kind: "monitor",
            began: NOW - 50_000,
            ended: NOW - 42_000,
          }),
        ],
        onInspectHelper: () => {},
      }),
    );

    expect(html).toContain("No tasks running");
    expect(html).toContain('class="going-ended-toggle" aria-expanded="true"');
    expect(html).toContain("3 ended");
    expect(html).toContain("1 failed");
    expect(html).toContain('aria-label="Inspect subagent Finished Subagent"');
    expect(html).toContain("Done · 1m 14s");
    expect(html).toContain("Subagent · gemini-pro · 19k tok");
    expect(html).toContain("Cancelled · 5s");
    expect(html).toContain("Lost · 8s");
    expect(html).toContain("Worked 15s in recent turns");
  });

  it("renders completed Plan progress bar with is-done class at 100%", () => {
    const summary = summarizePlan({
      steps: [
        { title: "One", state: "done" },
        { title: "Two", state: "completed" },
      ],
    });
    expect(summary.allDone).toBe(true);
    expect(classifyPlanStepState("active")).toBe("active");

    const html = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        plan: {
          steps: [
            { title: "One", state: "done" },
            { title: "Two", state: "completed" },
          ],
        },
        onInspectHelper: () => {},
      }),
    );
    expect(html).toContain("going-plan-fill is-done");
    expect(html).toContain("width:100%");
    expect(html).toContain("2/2 done");
  });
});

describe("PagesPopover SSR rendering", () => {
  it("renders page links with title or host+path fallback, relative time, and external link attrs", () => {
    expect(formatPageDisplayUrl("https://docs.example.com/guide/intro")).toBe(
      "docs.example.com/guide/intro",
    );
    expect(formatPageDisplayUrl("https://example.com/")).toBe("example.com");

    const html = renderToStaticMarkup(
      React.createElement(PagesPopoverContent, {
        nowMs: NOW,
        pages: [
          { url: "https://example.com/dashboard", title: "Live Dashboard", at: NOW - 180_000 },
          { url: "https://docs.example.com/reference", title: null, at: NOW - 30_000 },
        ],
      }),
    );

    expect(html).toContain('class="going-popover-body"');
    expect(html).toContain('aria-label="Pages"');
    expect(html).toContain("2 pages");
    expect(html).toContain('href="https://example.com/dashboard"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Live Dashboard");
    expect(html).toContain("3m ago");
    expect(html).toContain("docs.example.com/reference");
    expect(html).toContain("just now");
  });

  it("invokes onClose on page link click in desktop and embed modes while preserving embed stopPropagation", () => {
    const pages: ChatPage[] = [
      { url: "https://example.com/dashboard", title: "Live Dashboard", at: NOW - 10_000 },
    ];

    const findAnchor = (node: React.ReactNode): React.ReactElement<any> | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const child of node) {
          const hit = findAnchor(child);
          if (hit) return hit;
        }
        return null;
      }
      const el = node as React.ReactElement<any>;
      if (el.type === "a") return el;
      return findAnchor(el.props?.children);
    };

    // Desktop mode: invokes onClose, does not require stopPropagation
    let desktopClosed = 0;
    let desktopStopped = 0;
    const desktopTree = PagesPopoverContent({
      pages,
      embed: false,
      nowMs: NOW,
      onClose: () => {
        desktopClosed += 1;
      },
    });
    const desktopAnchor = findAnchor(desktopTree);
    expect(desktopAnchor).not.toBeNull();
    desktopAnchor!.props.onClick({
      stopPropagation: () => {
        desktopStopped += 1;
      },
    });
    expect(desktopClosed).toBe(1);
    expect(desktopStopped).toBe(0);

    // Embed mode: calls both stopPropagation and onClose
    let embedClosed = 0;
    let embedStopped = 0;
    const embedTree = PagesPopoverContent({
      pages,
      embed: true,
      nowMs: NOW,
      onClose: () => {
        embedClosed += 1;
      },
    });
    const embedAnchor = findAnchor(embedTree);
    expect(embedAnchor).not.toBeNull();
    embedAnchor!.props.onClick({
      stopPropagation: () => {
        embedStopped += 1;
      },
    });
    expect(embedClosed).toBe(1);
    expect(embedStopped).toBe(1);

    // Going.tsx PagesPopover closes popover when a page link is clicked
    const goingSrc = readFileSync(
      join(import.meta.dir, "..", "web", "src", "Going.tsx"),
      "utf8",
    );
    expect(goingSrc).toContain("onOpenChange(false);");
    expect(goingSrc).toMatch(/<PagesPopoverContent[\s\S]*?onClose=\{handleClose\}/);
  });
});

describe("SubagentView unknown live-task handling", () => {
  it("treats unknown && ended === null as running in resolveLiveSubagentTask and SubagentView status", () => {
    const unknownLive = makeTask({
      id: "sub-unk-live",
      title: "Live unknown helper",
      state: "unknown",
      ended: null,
      kind: "helper",
      talks: true,
    });
    const unknownFinished = makeTask({
      id: "sub-unk-live",
      title: "Live unknown helper",
      state: "unknown",
      ended: NOW - 1_000,
      kind: "helper",
      talks: true,
    });
    const doneTask = makeTask({
      id: "sub-unk-live",
      title: "Live unknown helper",
      state: "done",
      ended: NOW - 500,
      kind: "helper",
      talks: true,
    });

    // Parent transitioned to terminal (done or unknown with ended != null) while fetchedTask is still live
    expect(resolveLiveSubagentTask(doneTask, unknownLive).state).toBe("done");
    expect(resolveLiveSubagentTask(unknownFinished, unknownLive).ended).toBe(NOW - 1_000);
    // Still live on parent, fetchedTask also live -> keeps fetchedTask
    expect(resolveLiveSubagentTask(unknownLive, { ...unknownLive, step: "Scanning" }).step).toBe(
      "Scanning",
    );
    // Parent still live, fetchedTask finished -> uses fetchedTask terminal state
    expect(resolveLiveSubagentTask(unknownLive, doneTask).state).toBe("done");

    // SSR rendering shows Running / dot-working for unknown && ended === null
    const liveHtml = renderToStaticMarkup(
      React.createElement(SubagentViewContent, {
        paneId: "p1",
        task: unknownLive,
        onBack: () => {},
      }),
    );
    expect(liveHtml).toContain("dot-working");
    expect(liveHtml).toContain('aria-label="Running"');

    // SSR rendering shows Done / dot-done for unknown with ended timestamp
    const finishedHtml = renderToStaticMarkup(
      React.createElement(SubagentViewContent, {
        paneId: "p1",
        task: unknownFinished,
        onBack: () => {},
      }),
    );
    expect(finishedHtml).toContain("dot-done");
    expect(finishedHtml).toContain('aria-label="Done"');
  });
});

describe("Composer integration & CSS cleanup contracts", () => {
  it("renders Going & Pages chips inside .composer-bar and caps popover height at 420px", () => {
    expect(GOING_POPOVER_MAX_HEIGHT_PX).toBe(420);
    expect(computePopoverMaxHeight(600, GOING_POPOVER_MAX_HEIGHT_PX)).toBe(420);
    expect(computePopoverMaxHeight(260, GOING_POPOVER_MAX_HEIGHT_PX)).toBe(248);

    const html = renderToStaticMarkup(
      React.createElement(Composer, {
        paneId: "p1",
        conversation: "c1",
        draft: "",
        status: "working",
        plan: {
          steps: [
            { title: "Step 1", state: "done" },
            { title: "Step 2", state: "now" },
          ],
        },
        tasks: [makeTask({ id: "r1", title: "Subagent", state: "runs", kind: "helper", talks: true })],
        pages: [{ url: "https://example.com", title: "Home", at: NOW }],
        sending: false,
        actionBusy: false,
        sendError: null,
        onChangeDraft: () => {},
        onSend: () => {},
        onInterrupt: () => {},
      }),
    );

    expect(html).toContain('class="composer-bar"');
    expect(html).toContain('class="composer-chips"');
    expect(html).toContain("going-chip is-active is-working");
    expect(html).toContain("going-pages-chip");
    expect(html).not.toContain("meta-dock");
    expect(html).not.toContain("plan-dock");
    expect(html).not.toContain("tasks-dock");
  });

  it("prunes dead legacy dock CSS and defines Going chip & popover styles", () => {
    const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");
    const appSrc = readFileSync(join(import.meta.dir, "..", "web", "src", "App.tsx"), "utf8");

    expect(css).not.toContain(".meta-dock");
    expect(css).not.toContain(".plan-dock");
    expect(css).not.toContain(".tasks-dock");
    expect(css).not.toContain(".tasks-strip");
    expect(css).not.toContain(".plan-strip");
    expect(css).not.toContain(".meta-strip");

    expect(css).toContain(".composer-chips");
    expect(css).toContain(".going-chip");
    expect(css).toContain(".going-popover");
    expect(css).toContain(".pages-popover");

    expect(appSrc).not.toContain("GoalStrip");
    expect(appSrc).not.toContain("PagesStrip");
    expect(appSrc).not.toContain("PlanStrip");
    expect(appSrc).not.toContain("TasksStrip");
    expect(appSrc).toContain("tasks={chat?.tasks ?? []}");
  });
});
