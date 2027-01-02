import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatTask } from "../src/types.ts";
import { GoingChips, GoingPopover, partitionTasks } from "../web/src/Going.tsx";
import { resolveLiveSubagentTask, SubagentView } from "../web/src/SubagentView.tsx";

const NOW = Date.now();

function makeTask(overrides: Partial<ChatTask> & Pick<ChatTask, "id" | "title" | "state">): ChatTask {
  return {
    began: NOW - 30_000,
    ended: overrides.state === "runs" ? null : NOW - 5_000,
    ...overrides,
  };
}

describe("partitionTasks & Going background task presentation", () => {
  it("separates running tasks from finished/failed/cancelled/lost tasks without dropping completed subagents", () => {
    const runningCmd = makeTask({
      id: "run-1",
      title: "bun run compile",
      state: "runs",
      kind: "command",
    });
    const doneHelper = makeTask({
      id: "h1",
      title: "Audit auth flow",
      state: "done",
      kind: "helper",
      talks: true,
    });
    const failedHelper = makeTask({
      id: "h2",
      title: "Check migrations",
      state: "failed",
      kind: "helper",
      talks: true,
    });
    const cancelledCmd = makeTask({ id: "c1", title: "old build", state: "cancelled", kind: "command" });
    const lostMon = makeTask({ id: "l1", title: "stale watch", state: "lost", kind: "monitor" });

    const input = [cancelledCmd, doneHelper, runningCmd, failedHelper, lostMon];
    const snapshot = [...input];
    const { running, ended, failedCount } = partitionTasks(input);

    expect(running).toEqual([runningCmd]);
    expect(ended).toEqual([cancelledCmd, doneHelper, failedHelper, lostMon]);
    expect(failedCount).toBe(2);
    expect(input).toEqual(snapshot);
  });

  it("keeps finished subagents accessible via muted Background chip and auto-expanded ended list", () => {
    const tasks = [
      makeTask({ id: "h1", title: "Codebase Explorer", state: "done", kind: "helper", talks: true }),
      makeTask({ id: "h2", title: "Migration Runner", state: "failed", kind: "helper", talks: true }),
    ];

    const chipHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        tasks,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(chipHtml).toContain('class="going-chip"');
    expect(chipHtml).toContain("Background");

    const popoverHtml = renderToStaticMarkup(
      React.createElement(GoingPopover, {
        tasks,
        onInspectHelper: () => {},
      }),
    );
    expect(popoverHtml).toContain("No tasks running");
    expect(popoverHtml).toContain('aria-expanded="true"');
    expect(popoverHtml).toContain('aria-label="Inspect subagent Codebase Explorer"');
    expect(popoverHtml).toContain('aria-label="Inspect subagent Migration Runner"');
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

describe("styles.css and App.tsx Going & SubagentView modal contract", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");
  const appSource = readFileSync(join(import.meta.dir, "..", "web", "src", "App.tsx"), "utf8");

  it("removes legacy tasks strip styles and defines unified modal overlay & Going styles", () => {
    expect(css).not.toContain(".tasks-dock");
    expect(css).not.toContain(".tasks-strip");
    expect(css).toContain(".going-popover");
    expect(css).toContain(".subagent-modal-backdrop");
    expect(css).toContain(".subagent-modal");
    expect(css).toContain(".subagent-close-btn");
    expect(css).toContain("env(safe-area-inset-top)");
    expect(css).toContain("env(safe-area-inset-bottom)");
  });

  it("passes all chat.tasks into Composer and mounts SubagentView as overlay in both modes", () => {
    expect(appSource).toContain("tasks={chat?.tasks ?? []}");
    expect(appSource).toContain("currentHelperTask && route.paneId && (");
    expect(appSource).toContain("embed={route.embed}");
  });
});
