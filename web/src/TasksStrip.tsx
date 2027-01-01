import { useEffect, useState } from "react";
import type { ChatTask, ChatTaskKind, ChatTaskState } from "../../src/types.ts";
import { ChevronIcon, MonitorIcon, SubagentIcon, TerminalIcon, WorkflowIcon } from "./Icons.tsx";
import { formatDuration } from "./work-groups.ts";

/**
 * Keep only tasks worth surfacing above the composer:
 * - actively running tasks (`state === "runs"` — command, monitor, workflow, or subagent), and
 * - non-cancelled/non-lost inspectable subagents (`talks === true`).
 *
 * Drops `cancelled` and `lost` tasks completely, as well as finished non-subagent tasks
 * (which already appear in the main chat timeline).
 *
 * Running tasks are ordered first, followed by finished inspectable subagents,
 * preserving relative order within each group.
 */
export function filterVisibleStripTasks(tasks: readonly ChatTask[]): ChatTask[] {
  const running: ChatTask[] = [];
  const finishedHelpers: ChatTask[] = [];
  for (const task of tasks) {
    if (task.state === "cancelled" || task.state === "lost") {
      continue;
    }
    if (task.state === "runs") {
      running.push(task);
    } else if (task.talks === true) {
      finishedHelpers.push(task);
    }
  }
  return [...running, ...finishedHelpers];
}

function KindIcon({ kind, talks }: { kind?: ChatTaskKind; talks?: true }) {
  const effective = kind ?? (talks ? "helper" : "command");
  switch (effective) {
    case "helper":
      return <SubagentIcon size={14} />;
    case "monitor":
      return <MonitorIcon size={14} />;
    case "workflow":
      return <WorkflowIcon size={14} />;
    case "command":
    default:
      return <TerminalIcon size={14} />;
  }
}

function taskStateLabel(state: ChatTaskState): string {
  switch (state) {
    case "runs":
      return "Running";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "lost":
      return "Ended";
    case "unknown":
      return "Finished";
  }
}

function taskDurationSec(task: ChatTask, nowMs: number): number | null {
  if (task.began === null) return null;
  if (task.state === "runs") {
    return Math.max(0, Math.round((nowMs - task.began) / 1_000));
  }
  if (task.ended !== null && task.ended >= task.began) {
    return Math.max(1, Math.round((task.ended - task.began) / 1_000));
  }
  return null;
}

export function TasksStrip({
  tasks,
  onInspectHelper,
  defaultOpen = false,
}: {
  tasks: readonly ChatTask[];
  onInspectHelper: (task: ChatTask) => void;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const visibleTasks = filterVisibleStripTasks(tasks);
  const activeTasks = visibleTasks.filter((t) => t.state === "runs");
  const hasRunning = activeTasks.length > 0;

  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  if (visibleTasks.length === 0) return null;

  const failedCount = visibleTasks.filter((t) => t.state === "failed").length;

  let earliestActiveBegan: number | null = null;
  for (const t of activeTasks) {
    if (t.began !== null && (earliestActiveBegan === null || t.began < earliestActiveBegan)) {
      earliestActiveBegan = t.began;
    }
  }
  const activeElapsed =
    earliestActiveBegan !== null
      ? formatDuration(Math.max(0, Math.round((nowMs - earliestActiveBegan) / 1_000)))
      : null;

  const summaryText = hasRunning
    ? activeTasks.length === 1
      ? "1 background task"
      : `${activeTasks.length} background tasks`
    : visibleTasks.length === 1
      ? "1 subagent"
      : `${visibleTasks.length} subagents`;

  const singleRunningTitle = activeTasks.length === 1 ? activeTasks[0]!.title : null;

  return (
    <div className="tasks-dock">
      <div className={`tasks-strip${open ? " open" : ""}${hasRunning ? " running" : ""}`}>
        <button
          type="button"
          className="tasks-strip-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {hasRunning ? (
            <span className="dot dot-behind" aria-hidden="true" />
          ) : (
            <SubagentIcon size={14} className="tasks-strip-icon" />
          )}
          <span className="tasks-strip-label">{summaryText}</span>
          {!open && singleRunningTitle && (
            <span className="tasks-strip-preview">· {singleRunningTitle}</span>
          )}
          {!hasRunning && failedCount > 0 && (
            <span className="tasks-strip-err">· {failedCount} failed</span>
          )}
          <span className="tasks-strip-right">
            {hasRunning && activeElapsed && (
              <span className="tasks-strip-elapsed">{activeElapsed}</span>
            )}
            <ChevronIcon open={open} size={13} />
          </span>
        </button>

        {open && (
          <div className="tasks-list" role="list">
            {visibleTasks.map((task) => {
              const dur = taskDurationSec(task, nowMs);
              const stateText = taskStateLabel(task.state);
              const metaRight = dur !== null ? `${stateText} · ${formatDuration(dur)}` : stateText;
              const isHelper = task.talks === true;
              const content = (
                <>
                  <span className={`task-icon-wrap state-${task.state}`}>
                    <KindIcon kind={task.kind} talks={task.talks} />
                  </span>
                  <div className="task-item-main">
                    <div className="task-item-top">
                      <span className="task-item-title">{task.title}</span>
                      {task.model && <span className="task-model-meta">· {task.model}</span>}
                    </div>
                    {task.step && <div className="task-item-step">{task.step}</div>}
                  </div>
                  <div className="task-item-right">
                    <span className={`task-state-text state-${task.state}`}>{metaRight}</span>
                    {isHelper && <ChevronIcon size={12} />}
                  </div>
                </>
              );

              if (isHelper) {
                return (
                  <button
                    key={task.id}
                    type="button"
                    role="listitem"
                    className="task-item clickable"
                    aria-label={`Inspect subagent ${task.title}`}
                    onClick={() => onInspectHelper(task)}
                  >
                    {content}
                  </button>
                );
              }

              return (
                <div key={task.id} role="listitem" className="task-item">
                  {content}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
