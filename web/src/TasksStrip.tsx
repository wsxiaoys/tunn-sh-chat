import { useEffect, useState } from "react";
import type { ChatTask, ChatTaskKind, ChatTaskState } from "../../src/types.ts";
import { formatDuration } from "./work-groups.ts";

function KindIcon({ kind, talks }: { kind?: ChatTaskKind; talks?: true }) {
  const effective = kind ?? (talks ? "helper" : "command");
  switch (effective) {
    case "helper":
      return (
        <svg className="task-kind-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "monitor":
      return (
        <svg className="task-kind-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.35" />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </svg>
      );
    case "workflow":
      return (
        <svg className="task-kind-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <rect x="2" y="3" width="4" height="4" rx="1" stroke="currentColor" strokeWidth="1.3" />
          <rect x="10" y="9" width="4" height="4" rx="1" stroke="currentColor" strokeWidth="1.3" />
          <path d="M6 5h2.5a1.5 1.5 0 0 1 1.5 1.5V9" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      );
    case "command":
    default:
      return (
        <svg className="task-kind-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M3.5 5 6.5 8l-3 3M8 11h4.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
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
}: {
  tasks: readonly ChatTask[];
  onInspectHelper: (task: ChatTask) => void;
}) {
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeTasks = tasks.filter((t) => t.state === "runs");
  const hasRunning = activeTasks.length > 0;

  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  if (tasks.length === 0) return null;

  const failedCount = tasks.filter((t) => t.state === "failed").length;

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
      ? `1 background task running`
      : `${activeTasks.length} background tasks running`
    : `${tasks.length} background ${tasks.length === 1 ? "task" : "tasks"}`;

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
            <span className="dot dot-working" aria-hidden="true" />
          ) : (
            <span className={`tasks-done-dot${failedCount > 0 ? " fail" : ""}`} aria-hidden="true" />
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
            <span className={`work-chevron${open ? " open" : ""}`} aria-hidden="true">
              ▸
            </span>
          </span>
        </button>

        {open && (
          <div className="tasks-list" role="list">
            {tasks.map((task) => {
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
                      {task.model && <span className="task-model-chip">{task.model}</span>}
                    </div>
                    {task.step && <div className="task-item-step">{task.step}</div>}
                  </div>
                  <div className="task-item-right">
                    <span className={`task-state-text state-${task.state}`}>{metaRight}</span>
                    {isHelper && (
                      <span className="task-inspect-arrow" aria-hidden="true">
                        ›
                      </span>
                    )}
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
