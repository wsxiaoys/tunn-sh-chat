import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatTask } from "../src/types.ts";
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
  it("returns empty array when only cancelled, lost, and finished non-subagent tasks exist", () => {
    const tasks: ChatTask[] = [
      makeTask({ id: "t1", title: "bun test", state: "cancelled", kind: "command" }),
      makeTask({ id: "t2", title: "watch logs", state: "lost", kind: "monitor" }),
      makeTask({ id: "t3", title: "cargo build", state: "done", kind: "command" }),
      makeTask({ id: "t4", title: "deploy pipeline", state: "failed", kind: "workflow" }),
      makeTask({ id: "t5", title: "legacy job", state: "unknown", kind: "command" }),
      makeTask({ id: "t6", title: "non-talking helper", state: "done", kind: "helper" }),
      makeTask({ id: "t7", title: "aborted helper", state: "cancelled", kind: "helper", talks: true }),
      makeTask({ id: "t8", title: "orphaned helper", state: "lost", kind: "helper", talks: true }),
    ];

    expect(filterVisibleStripTasks(tasks)).toEqual([]);
  });

  it("keeps only actively running commands when paired with cancelled or finished commands", () => {
    const runningCmd = makeTask({
      id: "run-1",
      title: "bun run compile",
      state: "runs",
      kind: "command",
    });
    const tasks: ChatTask[] = [
      makeTask({ id: "c1", title: "old build", state: "cancelled", kind: "command" }),
      runningCmd,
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

  it("keeps only non-cancelled/non-lost inspectable subagents (talks: true) among finished tasks", () => {
    const doneSubagent = makeTask({
      id: "h1",
      title: "Audit auth flow",
      state: "done",
      kind: "helper",
      talks: true,
    });
    const failedSubagent = makeTask({
      id: "h2",
      title: "Check migrations",
      state: "failed",
      kind: "helper",
      talks: true,
    });
    const unknownSubagent = makeTask({
      id: "h3",
      title: "Draft summary",
      state: "unknown",
      kind: "helper",
      talks: true,
    });

    const tasks: ChatTask[] = [
      doneSubagent,
      makeTask({ id: "h-cancelled", title: "Cancelled agent", state: "cancelled", kind: "helper", talks: true }),
      makeTask({ id: "h-lost", title: "Lost agent", state: "lost", kind: "helper", talks: true }),
      makeTask({ id: "cmd-done", title: "pytest", state: "done", kind: "command" }),
      makeTask({ id: "cmd-failed", title: "lint", state: "failed", kind: "command" }),
      failedSubagent,
      unknownSubagent,
    ];

    expect(filterVisibleStripTasks(tasks)).toEqual([doneSubagent, failedSubagent, unknownSubagent]);
  });

  it("orders running tasks first and finished inspectable subagents second without mutating input", () => {
    const doneSub1 = makeTask({ id: "h1", title: "First helper", state: "done", kind: "helper", talks: true });
    const runCmd = makeTask({ id: "r1", title: "Running test", state: "runs", kind: "command" });
    const failedSub2 = makeTask({ id: "h2", title: "Second helper", state: "failed", kind: "helper", talks: true });
    const runSub = makeTask({ id: "r2", title: "Active helper", state: "runs", kind: "helper", talks: true });
    const cancelledCmd = makeTask({ id: "c1", title: "Cancelled", state: "cancelled", kind: "command" });

    const input = [doneSub1, cancelledCmd, runCmd, failedSub2, runSub];
    const snapshot = [...input];

    expect(filterVisibleStripTasks(input)).toEqual([runCmd, runSub, doneSub1, failedSub2]);
    expect(input).toEqual(snapshot);
  });
});

describe("TasksStrip SSR rendering", () => {
  it("renders empty markup (0px footprint) when only cancelled, lost, or finished commands remain", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "c1", title: "Cancelled job", state: "cancelled", kind: "command" }),
          makeTask({ id: "l1", title: "Lost monitor", state: "lost", kind: "monitor" }),
          makeTask({ id: "d1", title: "Completed build", state: "done", kind: "command" }),
          makeTask({ id: "f1", title: "Failed lint", state: "failed", kind: "command" }),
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
    expect(html).not.toContain("subagent");
  });

  it("renders plural background tasks count and orders expanded list running-first without dropped tasks", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "h1", title: "Finished Inspector", state: "done", kind: "helper", talks: true }),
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
    expect(html).not.toContain("Cancelled Noise");
    expect(html).not.toContain("Finished Shell");

    const buildPos = html.indexOf("Running Build");
    const reviewerPos = html.indexOf("Running Reviewer");
    const finishedPos = html.indexOf("Finished Inspector");
    expect(buildPos).toBeGreaterThan(-1);
    expect(reviewerPos).toBeGreaterThan(buildPos);
    expect(finishedPos).toBeGreaterThan(reviewerPos);
  });

  it("renders quiet singular subagent copy without green dot or leaked command failures", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "cmd-fail", title: "Failed shell", state: "failed", kind: "command" }),
          makeTask({ id: "cmd-cancel", title: "Cancelled shell", state: "cancelled", kind: "command" }),
          makeTask({ id: "h1", title: "Codebase Explorer", state: "done", kind: "helper", talks: true }),
        ],
        onInspectHelper: () => {},
      }),
    );

    expect(html).toContain('class="tasks-strip"');
    expect(html).not.toContain("running");
    expect(html).toContain("1 subagent");
    expect(html).not.toContain("1 subagents");
    expect(html).not.toContain("background task");
    expect(html).toContain("tasks-strip-icon");
    expect(html).not.toContain("tasks-done-dot");
    expect(html).not.toContain("dot-behind");
    expect(html).not.toContain("tasks-strip-err");
    expect(html).not.toContain("tasks-strip-elapsed");
  });

  it("renders plural subagents summary with failed count and clickable expanded items", () => {
    const html = renderToStaticMarkup(
      React.createElement(TasksStrip, {
        tasks: [
          makeTask({ id: "h1", title: "Security Auditor", state: "done", kind: "helper", talks: true }),
          makeTask({ id: "h2", title: "Migration Runner", state: "failed", kind: "helper", talks: true }),
          makeTask({ id: "h3", title: "Aborted Helper", state: "cancelled", kind: "helper", talks: true }),
          makeTask({ id: "d1", title: "Done Shell", state: "done", kind: "command" }),
        ],
        onInspectHelper: () => {},
        defaultOpen: true,
      }),
    );

    expect(html).toContain("2 subagents");
    expect(html).toContain("· 1 failed");
    expect(html).toContain('class="tasks-strip-err"');
    expect(html).not.toContain("tasks-done-dot");
    expect(html).not.toContain("Aborted Helper");
    expect(html).not.toContain("Done Shell");
    expect(html).toContain('aria-label="Inspect subagent Security Auditor"');
    expect(html).toContain('aria-label="Inspect subagent Migration Runner"');
  });
});

describe("styles.css and App.tsx tasks strip contract", () => {
  const css = readFileSync(join(import.meta.dir, "..", "web", "src", "styles.css"), "utf8");
  const appSource = readFileSync(join(import.meta.dir, "..", "web", "src", "App.tsx"), "utf8");

  it("replaces misleading green .tasks-done-dot with calm neutral .tasks-strip-icon", () => {
    expect(css).not.toContain(".tasks-done-dot");
    expect(css).toContain(".tasks-strip-icon");
    expect(css).toContain("color: var(--dim);");
  });

  it("gates TasksStrip rendering in App.tsx on filterVisibleStripTasks", () => {
    expect(appSource).toContain("filterVisibleStripTasks");
    expect(appSource).toContain("visibleStripTasks.length > 0");
  });
});
