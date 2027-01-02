import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatTask } from "../src/types.ts";
import { resolveLiveSubagentTask, SubagentView } from "../web/src/SubagentView.tsx";
import { filterVisibleStripTasks, TasksStrip } from "../web/src/TasksStrip.tsx";

const NOW = Date.now();

function makeTask(overrides: Partial<ChatTask> & Pick<ChatTask, "id" | "title" | "state">): ChatTask {
  return {
    began: NOW - 30_000,
    ended: overrides.state === "runs" ? null : NOW - 5_000,
    ...overrides,
  };
}

describe("filterVisibleStripTasks", () => {
  it("excludes every non-running task including finished, failed, cancelled, lost, and unknown subagents", () => {
    const tasks: ChatTask[] = [
      makeTask({ id: "t1", title: "bun test", state: "cancelled", kind: "command" }),
      makeTask({ id: "t2", title: "watch logs", state: "lost", kind: "monitor" }),
      makeTask({ id: "t3", title: "cargo build", state: "done", kind: "command" }),
      makeTask({ id: "t4", title: "deploy pipeline", state: "failed", kind: "workflow" }),
      makeTask({ id: "t5", title: "legacy job", state: "unknown", kind: "command" }),
      makeTask({ id: "t6", title: "non-talking helper", state: "done", kind: "helper" }),
      makeTask({ id: "t7", title: "done helper", state: "done", kind: "helper", talks: true }),
      makeTask({ id: "t8", title: "failed helper", state: "failed", kind: "helper", talks: true }),
      makeTask({ id: "t9", title: "unknown helper", state: "unknown", kind: "helper", talks: true }),
      makeTask({ id: "t10", title: "aborted helper", state: "cancelled", kind: "helper", talks: true }),
      makeTask({ id: "t11", title: "orphaned helper", state: "lost", kind: "helper", talks: true }),
    ];

    expect(filterVisibleStripTasks(tasks)).toEqual([]);
  });

  it("keeps only actively running tasks when paired with finished or failed tasks and subagents", () => {
    const runningCmd = makeTask({
      id: "run-1",
      title: "bun run compile",
      state: "runs",
      kind: "command",
    });
    const tasks: ChatTask[] = [
      makeTask({ id: "c1", title: "old build", state: "cancelled", kind: "command" }),
      makeTask({ id: "h1", title: "Audit auth flow", state: "done", kind: "helper", talks: true }),
      runningCmd,
      makeTask({ id: "h2", title: "Check migrations", state: "failed", kind: "helper", talks: true }),
      makeTask({ id: "d1", title: "typecheck", state: "done", kind: "command" }),
      makeTask({ id: "l1", title: "stale watch", state: "lost", kind: "monitor" }),
    ];

    expect(filterVisibleStripTasks(tasks)).toEqual([runningCmd]);
  });

  it("keeps running tasks of every kind (command, monitor, workflow, helper)", () => {
    const running: ChatTask[] = [
      makeTask({ id: "r1", title: "dev server", state: "runs", kind: "command" }),
      makeTask({ id: "r2", title: "watch ci", state: "runs", kind: "monitor" }),
      makeTask({ id: "r3", title: "release flow", state: "runs", kind: "workflow" }),
      makeTask({ id: "r4", title: "researcher", state: "runs", kind: "helper", talks: true }),
    ];

    expect(filterVisibleStripTasks(running)).toEqual(running);
  });

  it("preserves order among running tasks without mutating the input array", () => {
    const doneSub = makeTask({ id: "h1", title: "First helper", state: "done", kind: "helper", talks: true });
    const runCmd = makeTask({ id: "r1", title: "Running test", state: "runs", kind: "command" });
    const failedSub = makeTask({ id: "h2", title: "Second helper", state: "failed", kind: "helper", talks: true });
    const runSub = makeTask({ id: "r2", title: "Active helper", state: "runs", kind: "helper", talks: true });
    const cancelledCmd = makeTask({ id: "c1", title: "Cancelled", state: "cancelled", kind: "command" });

    const input = [doneSub, cancelledCmd, runCmd, failedSub, runSub];
    const snapshot = [...input];

    expect(filterVisibleStripTasks(input)).toEqual([runCmd, runSub]);
    expect(input).toEqual(snapshot);
  });
});

describe("TasksStrip SSR rendering", () => {
  it("renders empty markup (0px footprint) when no tasks are running, even with finished subagents", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "c1", title: "Cancelled job", state: "cancelled", kind: "command" }),
          makeTask({ id: "l1", title: "Lost monitor", state: "lost", kind: "monitor" }),
          makeTask({ id: "d1", title: "Completed build", state: "done", kind: "command" }),
          makeTask({ id: "f1", title: "Failed lint", state: "failed", kind: "command" }),
          makeTask({ id: "h1", title: "Codebase Explorer", state: "done", kind: "helper", talks: true }),
          makeTask({ id: "h2", title: "Migration Runner", state: "failed", kind: "helper", talks: true }),
          makeTask({ id: "h3", title: "Draft Summary", state: "unknown", kind: "helper", talks: true }),
          makeTask({ id: "hc", title: "Cancelled subagent", state: "cancelled", kind: "helper", talks: true }),
        ],
        onInspectHelper: () => {},
      }),
    );

    expect(html).toBe("");
    expect(html).not.toContain("tasks-dock");
    expect(html).not.toContain("tasks-strip");
  });

  it("renders active background task summary with preview and elapsed timer when one task runs", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "h1", title: "Done subagent", state: "done", kind: "helper", talks: true }),
          makeTask({ id: "c1", title: "Old cancelled cmd", state: "cancelled", kind: "command" }),
          makeTask({ id: "d1", title: "Old done cmd", state: "done", kind: "command" }),
          makeTask({ id: "r1", title: "bun test --watch", state: "runs", kind: "command" }),
        ],
        onInspectHelper: () => {},
      }),
    );

    expect(html).toContain('class="tasks-dock"');
    expect(html).toContain('class="tasks-strip running"');
    expect(html).toContain('class="dot dot-behind"');
    expect(html).toContain("1 background task");
    expect(html).toContain("· bun test --watch");
    expect(html).toContain('class="tasks-strip-elapsed"');
    expect(html).not.toContain("tasks-done-dot");
    expect(html).not.toContain("tasks-strip-icon");
    expect(html).not.toContain("tasks-strip-err");
    expect(html).not.toContain("subagent");
  });

  it("renders plural background tasks count and lists only running items when expanded", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "h1", title: "Finished Inspector", state: "done", kind: "helper", talks: true }),
          makeTask({ id: "h2", title: "Failed Inspector", state: "failed", kind: "helper", talks: true }),
          makeTask({ id: "c1", title: "Cancelled Noise", state: "cancelled", kind: "command" }),
          makeTask({ id: "d1", title: "Finished Shell", state: "done", kind: "command" }),
          makeTask({ id: "r1", title: "Running Build", state: "runs", kind: "command" }),
          makeTask({ id: "r2", title: "Running Reviewer", state: "runs", kind: "helper", talks: true }),
        ],
        onInspectHelper: () => {},
        defaultOpen: true,
      }),
    );

    expect(html).toContain("2 background tasks");
    expect(html).not.toContain("tasks-strip-preview");
    expect(html).not.toContain("Finished Inspector");
    expect(html).not.toContain("Failed Inspector");
    expect(html).not.toContain("Cancelled Noise");
    expect(html).not.toContain("Finished Shell");

    const buildPos = html.indexOf("Running Build");
    const reviewerPos = html.indexOf("Running Reviewer");
    expect(buildPos).toBeGreaterThan(-1);
    expect(reviewerPos).toBeGreaterThan(buildPos);
    expect(html).toContain('aria-label="Inspect subagent Running Reviewer"');
  });
});

describe("resolveLiveSubagentTask", () => {
  it("returns task prop when no fetched helper task exists yet", () => {
    const propTask = makeTask({ id: "h1", title: "Reviewer", state: "runs", kind: "helper", talks: true });
    expect(resolveLiveSubagentTask(propTask, undefined)).toBe(propTask);
  });

  it("immediately adopts terminal state from parent chat.tasks even if fetched helper task is still running", () => {
    const fetchedRunning = makeTask({
      id: "h1",
      title: "Reviewer",
      state: "runs",
      kind: "helper",
      talks: true,
      model: "claude-sonnet-4-6",
      tokens: 8_400,
    });
    const propDone = makeTask({
      id: "h1",
      title: "Reviewer",
      state: "done",
      kind: "helper",
      talks: true,
      ended: NOW,
    });

    const resolved = resolveLiveSubagentTask(propDone, fetchedRunning);
    expect(resolved.state).toBe("done");
    expect(resolved.ended).toBe(NOW);
    expect(resolved.model).toBe("claude-sonnet-4-6");
    expect(resolved.tokens).toBe(8_400);
  });

  it("adopts terminal state from fetched helper task when parent prop has not caught up yet", () => {
    const propRunning = makeTask({ id: "h1", title: "Reviewer", state: "runs", kind: "helper", talks: true });
    const fetchedFailed = makeTask({
      id: "h1",
      title: "Reviewer",
      state: "failed",
      kind: "helper",
      talks: true,
      ended: NOW,
    });

    expect(resolveLiveSubagentTask(propRunning, fetchedFailed)).toBe(fetchedFailed);
  });
});

describe("SubagentView SSR rendering", () => {
  it("renders as an accessible modal dialog with X close button and no Back button in embed mode", () => {
    const html = renderToStaticMarkup(
      React.createElement(SubagentView, {
        paneId: "%1",
        task: makeTask({
          id: "h1",
          title: "Audit auth flow",
          state: "runs",
          kind: "helper",
          talks: true,
          model: "claude-sonnet-4-6",
          tokens: 14_200,
        }),
        embed: true,
        onBack: () => {},
      }),
    );

    expect(html).toContain('class="subagent-modal-backdrop"');
    expect(html).toContain('class="subagent-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-task-state="runs"');
    expect(html).toContain('class="dot dot-working"');
    expect(html).toContain("Audit auth flow");
    expect(html).toContain("claude-sonnet-4-6 · 14k tok");
    expect(html).toContain('class="subagent-close-btn"');
    expect(html).toContain('aria-label="Close subagent"');
    expect(html).toContain("<svg");
    expect(html).not.toContain("subagent-back-btn");
    expect(html).not.toContain("<span>Back</span>");
    expect(html).not.toContain("subagent-readonly");
  });

  it("keeps embed modal mounted and updates live status indicator when subagent finishes or fails", () => {
    const doneHtml = renderToStaticMarkup(
      React.createElement(SubagentView, {
        paneId: "%1",
        task: makeTask({
          id: "h1",
          title: "Audit auth flow",
          state: "done",
          kind: "helper",
          talks: true,
        }),
        embed: true,
        onBack: () => {},
      }),
    );
    expect(doneHtml).toContain('role="dialog"');
    expect(doneHtml).toContain('data-task-state="done"');
    expect(doneHtml).toContain('class="dot dot-done"');
    expect(doneHtml).not.toContain("subagent-back-btn");

    const failedHtml = renderToStaticMarkup(
      React.createElement(SubagentView, {
        paneId: "%1",
        task: makeTask({
          id: "h2",
          title: "Migration check",
          state: "failed",
          kind: "helper",
          talks: true,
        }),
        embed: true,
        onBack: () => {},
      }),
    );
    expect(failedHtml).toContain('role="dialog"');
    expect(failedHtml).toContain('data-task-state="failed"');
    expect(failedHtml).toContain('class="dot dot-error"');
    expect(failedHtml).not.toContain("subagent-back-btn");
  });

  it("renders unified centered modal dialog in non-embed desktop mode too", () => {
    const html = renderToStaticMarkup(
      React.createElement(SubagentView, {
        paneId: "%1",
        task: makeTask({
          id: "h1",
          title: "Audit auth flow",
          state: "runs",
          kind: "helper",
          talks: true,
          model: "claude-sonnet-4-6",
          tokens: 14_200,
        }),
        embed: false,
        onBack: () => {},
      }),
    );

    expect(html).toContain('class="subagent-modal-backdrop"');
    expect(html).toContain('class="subagent-modal"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('class="subagent-close-btn"');
    expect(html).toContain("Audit auth flow");
    expect(html).toContain("claude-sonnet-4-6 · 14k tok");
    expect(html).not.toContain("subagent-back-btn");
    expect(html).not.toContain("subagent-readonly");
  });
});

describe("styles.css and App.tsx tasks strip & modal contract", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");
  const appSource = readFileSync(join(import.meta.dir, "..", "web", "src", "App.tsx"), "utf8");

  it("removes obsolete non-running tasks strip styles and defines unified modal overlay styles", () => {
    expect(css).not.toContain(".tasks-done-dot");
    expect(css).not.toContain(".tasks-strip-icon");
    expect(css).not.toContain(".tasks-strip-err");
    expect(css).toContain(".subagent-modal-backdrop");
    expect(css).toContain(".subagent-modal");
    expect(css).toContain(".subagent-close-btn");
    expect(css).toContain("env(safe-area-inset-top)");
    expect(css).toContain("env(safe-area-inset-bottom)");
  });

  it("gates TasksStrip on filterVisibleStripTasks and mounts SubagentView as overlay in both modes", () => {
    expect(appSource).toContain("filterVisibleStripTasks");
    expect(appSource).toContain("visibleStripTasks.length > 0");
    expect(appSource).toContain("currentHelperTask && route.paneId && (");
    expect(appSource).toContain("embed={route.embed}");
  });
});
