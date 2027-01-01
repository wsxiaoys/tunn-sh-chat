import { useEffect, useState } from "react";
import type { ChatTask, ChatTaskKind } from "../../src/types.ts";
import { ChevronIcon, MonitorIcon, SubagentIcon, TerminalIcon, WorkflowIcon } from "./Icons.tsx";
import { formatDuration } from "./work-groups.ts";

/**
 * Keep only actively running background tasks (`state === "runs"` — command,
 * monitor, workflow, or subagent) above the composer.
 *
 * Finished, failed, cancelled, lost, and unknown tasks (including completed
 * subagents) are excluded so the strip disappears once active work finishes.
 */
export function filterVisibleStripTasks(tasks: readonly ChatTask[]): ChatTask[] {
  return tasks.filter((task) => task.state === "runs");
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

function runningDurationSec(task: ChatTask, nowMs: number): number | null {
  if (task.began === null) return null;
  return Math.max(0, Math.round((nowMs - task.began) / 1_000));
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
  const hasRunning = visibleTasks.length > 0;

  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  if (!hasRunning) return null;

  let earliestActiveBegan: number | null = null;
  for (const t of visibleTasks) {
    if (t.began !== null && (earliestActiveBegan === null || t.began < earliestActiveBegan)) {
      earliestActiveBegan = t.began;
    }
  }
  const activeElapsed =
    earliestActiveBegan !== null
      ? formatDuration(Math.max(0, Math.round((nowMs - earliestActiveBegan) / 1_000)))
      : null;

  const summaryText =
    visibleTasks.length === 1
      ? "1 background task"
      : `${visibleTasks.length} background tasks`;

  const singleRunningTitle = visibleTasks.length === 1 ? visibleTasks[0]!.title : null;

  return (
    <div className="tasks-dock">
      <div className={`tasks-strip${open ? " open" : ""} running`}>
        <button
          type="button"
          className="tasks-strip-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="dot dot-behind" aria-hidden="true" />
          <span className="tasks-strip-label">{summaryText}</span>
          {!open && singleRunningTitle && (
            <span className="tasks-strip-preview">· {singleRunningTitle}</span>
          )}
          <span className="tasks-strip-right">
            {activeElapsed && (
              <span className="tasks-strip-elapsed">{activeElapsed}</span>
            )}
            <ChevronIcon open={open} size={13} />
          </span>
        </button>

        {open && (
          <div className="tasks-list" role="list">
            {visibleTasks.map((task) => {
              const dur = runningDurationSec(task, nowMs);
              const metaRight = dur !== null ? `Running · ${formatDuration(dur)}` : "Running";
              const isHelper = task.talks === true;
              const content = (
                <>
                  <span className="task-icon-wrap state-runs">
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
                    <span className="task-state-text state-runs">{metaRight}</span>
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
