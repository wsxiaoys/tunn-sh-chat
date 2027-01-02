import { Popover } from "@base-ui/react/popover";
import { type RefObject, useEffect, useRef, useState } from "react";
import type {
  ChatGoal,
  ChatGoalState,
  ChatPage,
  ChatPlan,
  ChatPlanStep,
  ChatTask,
  ChatTaskKind,
} from "../../src/types.ts";
import {
  AlertIcon,
  CheckIcon,
  ChecklistIcon,
  ChevronIcon,
  CircleIcon,
  ClockIcon,
  ExternalLinkIcon,
  FileIcon,
  GlobeIcon,
  LayersIcon,
  SlashCircleIcon,
  SpinnerIcon,
  TargetIcon,
  XIcon,
} from "./Icons.tsx";
import { LinkedText } from "./LinkedText.tsx";
import { formatRelativeTime } from "./time-format.ts";
import { formatBytes, formatDuration, formatTokens } from "./work-groups.ts";

export type PlanStepKind = "done" | "active" | "pending";

export function classifyPlanStepState(state: string): PlanStepKind {
  const normalized = state.trim().toLowerCase();
  if (normalized === "done" || normalized === "completed") return "done";
  if (normalized === "now" || normalized === "in_progress" || normalized === "active") {
    return "active";
  }
  return "pending";
}

export interface ClassifiedPlanStep {
  step: ChatPlanStep;
  kind: PlanStepKind;
}

export interface PlanSummary {
  steps: ClassifiedPlanStep[];
  doneCount: number;
  totalCount: number;
  activeStep: ChatPlanStep | null;
  allDone: boolean;
}

export function summarizePlan(plan: ChatPlan | null | undefined): PlanSummary {
  const rawSteps = plan?.steps ?? [];
  const steps: ClassifiedPlanStep[] = rawSteps.map((step) => ({
    step,
    kind: classifyPlanStepState(step.state),
  }));
  const doneCount = steps.filter((item) => item.kind === "done").length;
  const totalCount = steps.length;
  const activeStep =
    steps.find((item) => item.kind === "active")?.step ??
    steps.find((item) => item.kind === "pending")?.step ??
    null;
  return {
    steps,
    doneCount,
    totalCount,
    activeStep,
    allDone: totalCount > 0 && doneCount === totalCount,
  };
}

/**
 * Mirror Ovis `goesOn`: a task is actively running when `state === "runs"`
 * or when `state === "unknown"` without a recorded `ended` timestamp.
 */
export function isTaskRunning(task: Pick<ChatTask, "state" | "ended">): boolean {
  return task.state === "runs" || (task.state === "unknown" && task.ended === null);
}

export interface PartitionedTasks {
  running: ChatTask[];
  ended: ChatTask[];
  failedCount: number;
}

export function partitionTasks(tasks: readonly ChatTask[]): PartitionedTasks {
  const running: ChatTask[] = [];
  const ended: ChatTask[] = [];
  let failedCount = 0;

  for (const task of tasks) {
    if (isTaskRunning(task)) {
      running.push(task);
    } else {
      ended.push(task);
      if (task.state === "failed" || task.state === "lost") {
        failedCount += 1;
      }
    }
  }

  return { running, ended, failedCount };
}

export function shouldDefaultEndedOpen(params: {
  runningCount: number;
  planStepCount: number;
  hasGoal: boolean;
  endedCount: number;
}): boolean {
  return (
    params.endedCount > 0 &&
    params.runningCount === 0 &&
    params.planStepCount === 0 &&
    !params.hasGoal
  );
}

export function goalStateLabel(state: ChatGoalState): string | null {
  switch (state) {
    case "paused":
      return "Paused";
    case "blocked":
      return "Blocked";
    case "limited":
      return "Limited";
    case "done":
      return "Done";
    case "active":
    case "unknown":
    default:
      return null;
  }
}

export function taskKindLabel(task: Pick<ChatTask, "kind" | "talks">): string {
  const effective: ChatTaskKind = task.kind ?? (task.talks ? "helper" : "command");
  switch (effective) {
    case "helper":
      return "Subagent";
    case "monitor":
      return "Monitor";
    case "workflow":
      return "Workflow";
    case "command":
    default:
      return "Command";
  }
}

export function taskStateLabel(task: Pick<ChatTask, "state" | "ended">): string {
  if (isTaskRunning(task)) return "Running";
  switch (task.state) {
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "lost":
      return "Lost";
    case "unknown":
    default:
      return "Ended";
  }
}

export function taskDurationSec(task: ChatTask, nowMs: number): number | null {
  if (task.began === null) return null;
  if (isTaskRunning(task)) {
    return Math.max(0, Math.round((nowMs - task.began) / 1_000));
  }
  if (task.ended !== null) {
    return Math.max(0, Math.round((task.ended - task.began) / 1_000));
  }
  return null;
}

export function formatPageDisplayUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${u.host}${path}`;
  } catch {
    return rawUrl;
  }
}

export type GoingChipTone = "muted" | "active" | "working" | "blocked";

export interface GoingChipModel {
  visible: boolean;
  hasGoal: boolean;
  hasPlan: boolean;
  hasTasks: boolean;
  plan: PlanSummary;
  tasks: PartitionedTasks;
  goalText: string;
  goalState: string | null;
  tone: GoingChipTone;
  ariaLabel: string;
}

export function buildGoingChipModel(params: {
  goal?: ChatGoal | null;
  plan?: ChatPlan | null;
  tasks?: readonly ChatTask[];
}): GoingChipModel {
  const goalText = params.goal?.text.trim() ?? "";
  const hasGoal = goalText.length > 0;
  const goalState = hasGoal && params.goal ? goalStateLabel(params.goal.state) : null;
  const plan = summarizePlan(params.plan);
  const hasPlan = plan.totalCount > 0;
  const rawTasks = params.tasks ?? [];
  const tasks = partitionTasks(rawTasks);
  const hasTasks = rawTasks.length > 0;
  const visible = hasTasks || hasPlan || hasGoal;

  let tone: GoingChipTone = "muted";
  if (hasGoal && params.goal?.state === "blocked") {
    tone = "blocked";
  } else if (tasks.running.length > 0) {
    tone = "working";
  } else if (
    (hasPlan && plan.doneCount < plan.totalCount) ||
    (hasGoal && (params.goal?.state === "active" || params.goal?.state === "limited"))
  ) {
    tone = "active";
  }

  const labelParts: string[] = [];
  if (hasPlan) {
    const stepSuffix = plan.activeStep ? ` (${plan.activeStep.title})` : "";
    labelParts.push(`Plan ${plan.doneCount}/${plan.totalCount}${stepSuffix}`);
  }
  if (tasks.running.length > 0) {
    labelParts.push(`${tasks.running.length} running`);
  } else if (tasks.ended.length > 0) {
    const failSuffix = tasks.failedCount > 0 ? `, ${tasks.failedCount} failed` : "";
    labelParts.push(
      `${hasPlan ? "" : "Background · "}${tasks.ended.length} ended${failSuffix}`,
    );
  }
  if (hasGoal) {
    labelParts.push(goalState ? `Goal (${goalState})` : "Goal");
  }

  return {
    visible,
    hasGoal,
    hasPlan,
    hasTasks,
    plan,
    tasks,
    goalText,
    goalState,
    tone,
    ariaLabel: labelParts.join(" · ") || "Background activity",
  };
}

function PlanStepIcon({ kind }: { kind: PlanStepKind }) {
  switch (kind) {
    case "done":
      return <CheckIcon size={13} />;
    case "active":
      return <SpinnerIcon size={13} />;
    case "pending":
      return <CircleIcon size={12} />;
  }
}

function TaskStatusIcon({ task }: { task: ChatTask }) {
  if (isTaskRunning(task)) {
    return <SpinnerIcon size={13} />;
  }
  switch (task.state) {
    case "done":
      return <CheckIcon size={13} />;
    case "failed":
      return <XIcon size={13} />;
    case "lost":
      return <AlertIcon size={13} />;
    case "cancelled":
      return <SlashCircleIcon size={13} />;
    case "unknown":
    default:
      return <CircleIcon size={12} />;
  }
}

function taskStatusClass(task: ChatTask): string {
  if (isTaskRunning(task)) return "state-runs";
  switch (task.state) {
    case "done":
      return "state-done";
    case "failed":
      return "state-failed";
    case "lost":
      return "state-lost";
    case "cancelled":
      return "state-cancelled";
    default:
      return "state-unknown";
  }
}

function TaskRow({
  task,
  nowMs,
  showStep,
  onInspectHelper,
  onClose,
}: {
  task: ChatTask;
  nowMs: number;
  showStep: boolean;
  onInspectHelper: (task: ChatTask) => void;
  onClose?: () => void;
}) {
  const running = isTaskRunning(task);
  const dur = taskDurationSec(task, nowMs);
  const stateText = taskStateLabel(task);
  const rightMeta = dur !== null ? `${stateText} · ${formatDuration(dur)}` : stateText;
  const subMetaParts: string[] = [taskKindLabel(task)];
  if (task.model) subMetaParts.push(task.model);
  if (typeof task.tokens === "number" && task.tokens > 0) {
    subMetaParts.push(`${formatTokens(task.tokens)} tok`);
  }
  const subMeta = subMetaParts.join(" · ");
  const isHelper = task.talks === true;
  const statusCls = taskStatusClass(task);

  const content = (
    <>
      <span className={`going-task-icon ${statusCls}`} aria-hidden="true">
        <TaskStatusIcon task={task} />
      </span>
      <div className="going-task-main">
        <div className="going-task-top">
          <span className="going-task-title">{task.title}</span>
          <span className="going-task-right">
            <span className={`going-task-state ${statusCls}`}>{rightMeta}</span>
            {isHelper && <ChevronIcon size={12} className="going-task-chevron" />}
          </span>
        </div>
        {subMeta && <div className="going-task-meta">{subMeta}</div>}
        {showStep && running && task.step && (
          <div className="going-task-step" title={task.step}>
            {task.step}
          </div>
        )}
      </div>
    </>
  );

  if (isHelper) {
    return (
      <button
        type="button"
        role="listitem"
        className="going-task-item clickable"
        aria-label={`Inspect subagent ${task.title}`}
        onClick={() => {
          onClose?.();
          onInspectHelper(task);
        }}
      >
        {content}
      </button>
    );
  }

  return (
    <div role="listitem" className="going-task-item">
      {content}
    </div>
  );
}

export interface GoingPopoverContentProps {
  goal?: ChatGoal | null;
  plan?: ChatPlan | null;
  tasks?: readonly ChatTask[];
  worked?: number;
  workedWhole?: boolean;
  workedBytes?: number;
  embed?: boolean;
  nowMs?: number;
  defaultEndedOpen?: boolean;
  onInspectHelper: (task: ChatTask) => void;
  onClose?: () => void;
}

export function GoingPopoverContent({
  goal,
  plan,
  tasks = [],
  worked,
  workedWhole,
  workedBytes,
  embed = false,
  nowMs: fixedNowMs,
  defaultEndedOpen,
  onInspectHelper,
  onClose,
}: GoingPopoverContentProps) {
  const model = buildGoingChipModel({ goal, plan, tasks });
  const hasRunning = model.tasks.running.length > 0;

  const [endedOpen, setEndedOpen] = useState<boolean>(() =>
    defaultEndedOpen !== undefined
      ? defaultEndedOpen
      : shouldDefaultEndedOpen({
          runningCount: model.tasks.running.length,
          planStepCount: model.plan.totalCount,
          hasGoal: model.hasGoal,
          endedCount: model.tasks.ended.length,
        }),
  );

  const endedListRef = useRef<HTMLDivElement | null>(null);
  const userToggledEndedRef = useRef(false);

  useEffect(() => {
    if (!endedOpen || !userToggledEndedRef.current) return;
    userToggledEndedRef.current = false;
    endedListRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [endedOpen]);

  const [liveNowMs, setLiveNowMs] = useState<number>(() => fixedNowMs ?? Date.now());
  const nowMs = fixedNowMs ?? liveNowMs;

  useEffect(() => {
    if (fixedNowMs !== undefined || !hasRunning) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [fixedNowMs, hasRunning]);

  if (!model.visible) return null;

  const progressPct =
    model.plan.totalCount > 0
      ? Math.round((model.plan.doneCount / model.plan.totalCount) * 100)
      : 0;
  const workedText =
    typeof worked === "number" && worked >= 1_000
      ? formatDuration(Math.round(worked / 1_000))
      : null;
  const workedLabel = workedText
    ? workedWhole
      ? `Worked ${workedText}`
      : `Worked ${workedText} in recent turns`
    : null;
  const bytesText =
    typeof workedBytes === "number" && Number.isFinite(workedBytes) && workedBytes > 0
      ? formatBytes(workedBytes)
      : null;
  const footerParts = [workedLabel, bytesText].filter((p): p is string => Boolean(p));

  return (
    <>
      <div className="going-popover-body">
        {model.hasGoal && goal && (
          <section className="going-section going-goal-section" aria-label="Goal">
            <div className="going-section-head">
              <span className="going-section-title">Goal</span>
              {model.goalState && (
                <span className={`going-goal-state state-${goal.state}`}>
                  {model.goalState}
                </span>
              )}
            </div>
            <div className="going-goal-body">
              <LinkedText text={model.goalText} embed={embed} />
            </div>
          </section>
        )}

        {model.hasPlan && (
          <section className="going-section going-plan-section" aria-label="Plan">
            <div className="going-section-head">
              <span className="going-section-title">Plan</span>
              <span className="going-section-meta">
                {model.plan.doneCount}/{model.plan.totalCount} done
              </span>
            </div>
            <div className="going-plan-bar" aria-hidden="true">
              <div
                className={`going-plan-fill${model.plan.allDone ? " is-done" : ""}`}
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="going-plan-list" role="list">
              {model.plan.steps.map(({ step, kind }, idx) => (
                <div
                  key={`${idx}-${step.title}`}
                  role="listitem"
                  className={`going-plan-step ${kind}`}
                >
                  <span className={`going-plan-step-icon ${kind}`} aria-hidden="true">
                    <PlanStepIcon kind={kind} />
                  </span>
                  <span className="going-plan-step-title">{step.title}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {model.hasTasks && (
          <section className="going-section going-tasks-section" aria-label="Background">
            <div className="going-section-head">
              <span className="going-section-title">Background</span>
              {model.tasks.running.length > 0 && (
                <span className="going-section-meta">
                  {model.tasks.running.length} running
                </span>
              )}
            </div>

            {model.tasks.running.length > 0 ? (
              <div className="going-task-list" role="list">
                {model.tasks.running.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    nowMs={nowMs}
                    showStep
                    onInspectHelper={onInspectHelper}
                    onClose={onClose}
                  />
                ))}
              </div>
            ) : (
              <div className="going-empty-running">No tasks running</div>
            )}

            {model.tasks.ended.length > 0 && (
              <div className="going-ended-group">
                <button
                  type="button"
                  className="going-ended-toggle"
                  aria-expanded={endedOpen}
                  onClick={() => {
                    userToggledEndedRef.current = true;
                    setEndedOpen((v) => !v);
                  }}
                >
                  <ChevronIcon open={endedOpen} size={12} />
                  <span>{model.tasks.ended.length} ended</span>
                  {model.tasks.failedCount > 0 && (
                    <>
                      <span className="going-ended-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="going-ended-failed">
                        {model.tasks.failedCount} failed
                      </span>
                    </>
                  )}
                </button>
                {endedOpen && (
                  <div ref={endedListRef} className="going-task-list going-ended-list" role="list">
                    {model.tasks.ended.map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        nowMs={nowMs}
                        showStep={false}
                        onInspectHelper={onInspectHelper}
                        onClose={onClose}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </div>

      {footerParts.length > 0 && (
        <div className="going-popover-footer">
          {workedLabel ? (
            <ClockIcon size={12} className="going-footer-icon" />
          ) : (
            <FileIcon size={12} className="going-footer-icon" />
          )}
          <span>{footerParts.join(" · ")}</span>
        </div>
      )}
    </>
  );
}

export interface GoingPopoverProps extends GoingPopoverContentProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef?: RefObject<HTMLElement | null>;
  maxHeight?: number;
}

export function GoingPopover({
  open,
  onOpenChange,
  anchorRef,
  maxHeight,
  goal,
  plan,
  tasks = [],
  worked,
  workedWhole,
  workedBytes,
  embed = false,
  nowMs,
  defaultEndedOpen,
  onInspectHelper,
  onClose,
}: GoingPopoverProps) {
  const model = buildGoingChipModel({ goal, plan, tasks });
  if (!model.visible) return null;

  const toneClass =
    model.tone === "blocked"
      ? " is-blocked"
      : model.tone === "working"
        ? " is-active is-working"
        : model.tone === "active"
          ? " is-active"
          : "";

  const handleClose = () => {
    onClose?.();
    onOpenChange(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)}>
      <Popover.Trigger
        className={`going-chip${toneClass}${open ? " open" : ""}`}
        aria-expanded={open}
        aria-label={model.ariaLabel}
        title={model.ariaLabel}
      >
        {model.hasPlan && (
          <>
            <ChecklistIcon size={13} className="going-chip-icon" />
            <span className="going-chip-plan">
              <span className="going-chip-word">Plan </span>
              {model.plan.doneCount}/{model.plan.totalCount}
            </span>
            {model.plan.activeStep && (
              <span className="going-chip-step">· {model.plan.activeStep.title}</span>
            )}
          </>
        )}
        {model.hasPlan && model.tasks.running.length > 0 && (
          <span className="going-chip-divider" aria-hidden="true" />
        )}
        {model.tasks.running.length > 0 ? (
          <>
            <span className="dot dot-behind" aria-hidden="true" />
            <span className="going-chip-running">
              {model.tasks.running.length}
              {!model.hasPlan && <span className="going-chip-word"> running</span>}
            </span>
          </>
        ) : !model.hasPlan && model.hasTasks ? (
          <>
            <LayersIcon size={13} className="going-chip-icon" />
            <span className="going-chip-label">Background</span>
          </>
        ) : !model.hasPlan && !model.hasTasks && model.hasGoal ? (
          <>
            <TargetIcon size={13} className="going-chip-icon" />
            <span className="going-chip-label">Goal</span>
          </>
        ) : null}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          anchor={anchorRef}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={{ top: embed ? 10 : 56, right: 10, bottom: 10, left: 10 }}
          collisionAvoidance={{ side: "none", align: "shift" }}
          className="going-popover-positioner"
        >
          <Popover.Popup
            className="going-popover"
            data-embed={embed ? "true" : undefined}
            style={maxHeight !== undefined ? { maxHeight: `${maxHeight}px` } : undefined}
            aria-label="Activity, plan, and goal"
          >
            <GoingPopoverContent
              goal={goal}
              plan={plan}
              tasks={tasks}
              worked={worked}
              workedWhole={workedWhole}
              workedBytes={workedBytes}
              embed={embed}
              nowMs={nowMs}
              defaultEndedOpen={defaultEndedOpen}
              onInspectHelper={onInspectHelper}
              onClose={handleClose}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export interface PagesPopoverContentProps {
  pages: readonly ChatPage[];
  embed?: boolean;
  nowMs?: number;
  onClose?: () => void;
}

export function PagesPopoverContent({
  pages,
  embed = false,
  nowMs: fixedNowMs,
  onClose,
}: PagesPopoverContentProps) {
  if (pages.length === 0) return null;

  const nowMs = fixedNowMs ?? Date.now();
  const countLabel = pages.length === 1 ? "1 page" : `${pages.length} pages`;

  return (
    <div className="going-popover-body">
      <section className="going-section going-pages-section" aria-label="Pages">
        <div className="going-section-head">
          <span className="going-section-title">Pages</span>
          <span className="going-section-meta">{countLabel}</span>
        </div>
        <div className="going-pages-list" role="list">
          {pages.map((page, idx) => {
            const title = page.title?.trim() || formatPageDisplayUrl(page.url);
            const rel = page.at !== null ? formatRelativeTime(page.at, nowMs) : "";
            return (
              <a
                key={`${page.url}-${idx}`}
                role="listitem"
                className="going-page-item"
                href={page.url}
                target="_blank"
                rel="noopener noreferrer"
                title={page.url}
                onClick={
                  embed || onClose
                    ? (e) => {
                        if (embed) e.stopPropagation();
                        onClose?.();
                      }
                    : undefined
                }
              >
                <GlobeIcon size={13} className="going-page-icon" />
                <span className="going-page-title">{title}</span>
                {rel && <span className="going-page-time">{rel}</span>}
                <ExternalLinkIcon size={12} className="going-page-ext" />
              </a>
            );
          })}
        </div>
      </section>
    </div>
  );
}

export interface PagesPopoverProps extends PagesPopoverContentProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef?: RefObject<HTMLElement | null>;
  maxHeight?: number;
}

export function PagesPopover({
  open,
  onOpenChange,
  anchorRef,
  maxHeight,
  pages,
  embed = false,
  nowMs,
  onClose,
}: PagesPopoverProps) {
  if (pages.length === 0) return null;

  const pagesCountLabel = pages.length === 1 ? "1 page" : `${pages.length} pages`;
  const firstPage = pages[0];
  const pagesTitle = firstPage
    ? `${pagesCountLabel} · ${firstPage.title?.trim() || formatPageDisplayUrl(firstPage.url)}`
    : pagesCountLabel;

  const handleClose = () => {
    onClose?.();
    onOpenChange(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)}>
      <Popover.Trigger
        className={`going-chip going-pages-chip${open ? " open" : ""}`}
        aria-expanded={open}
        aria-label={pagesCountLabel}
        title={pagesTitle}
      >
        <GlobeIcon size={13} className="going-chip-icon" />
        <span className="going-chip-pages">
          {pages.length}
          <span className="going-chip-word">
            {pages.length === 1 ? " page" : " pages"}
          </span>
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          anchor={anchorRef}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={{ top: embed ? 10 : 56, right: 10, bottom: 10, left: 10 }}
          collisionAvoidance={{ side: "none", align: "shift" }}
          className="going-popover-positioner"
        >
          <Popover.Popup
            className="going-popover pages-popover"
            data-embed={embed ? "true" : undefined}
            style={maxHeight !== undefined ? { maxHeight: `${maxHeight}px` } : undefined}
            aria-label="Pages"
          >
            <PagesPopoverContent
              pages={pages}
              embed={embed}
              nowMs={nowMs}
              onClose={handleClose}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function GoingChips({
  goal,
  plan,
  tasks = [],
  pages = [],
  worked,
  workedWhole,
  workedBytes,
  embed = false,
  goingOpen,
  pagesOpen,
  anchorRef,
  maxHeight,
  onGoingOpenChange,
  onPagesOpenChange,
  onToggleGoing,
  onTogglePages,
  onInspectHelper,
}: {
  goal?: ChatGoal | null;
  plan?: ChatPlan | null;
  tasks?: readonly ChatTask[];
  pages?: readonly ChatPage[];
  worked?: number;
  workedWhole?: boolean;
  workedBytes?: number;
  embed?: boolean;
  goingOpen: boolean;
  pagesOpen: boolean;
  anchorRef?: RefObject<HTMLElement | null>;
  maxHeight?: number;
  onGoingOpenChange?: (open: boolean) => void;
  onPagesOpenChange?: (open: boolean) => void;
  onToggleGoing?: () => void;
  onTogglePages?: () => void;
  onInspectHelper?: (task: ChatTask) => void;
}) {
  const model = buildGoingChipModel({ goal, plan, tasks });
  const hasPages = pages.length > 0;

  if (!model.visible && !hasPages) return null;

  const handleGoingOpenChange = (nextOpen: boolean) => {
    if (onGoingOpenChange) {
      onGoingOpenChange(nextOpen);
    } else if (nextOpen !== goingOpen) {
      onToggleGoing?.();
    }
  };

  const handlePagesOpenChange = (nextOpen: boolean) => {
    if (onPagesOpenChange) {
      onPagesOpenChange(nextOpen);
    } else if (nextOpen !== pagesOpen) {
      onTogglePages?.();
    }
  };

  return (
    <div className="composer-chips">
      {model.visible && (
        <GoingPopover
          open={goingOpen}
          onOpenChange={handleGoingOpenChange}
          anchorRef={anchorRef}
          maxHeight={maxHeight}
          goal={goal}
          plan={plan}
          tasks={tasks}
          worked={worked}
          workedWhole={workedWhole}
          workedBytes={workedBytes}
          embed={embed}
          onInspectHelper={onInspectHelper ?? (() => {})}
        />
      )}

      {hasPages && (
        <PagesPopover
          open={pagesOpen}
          onOpenChange={handlePagesOpenChange}
          anchorRef={anchorRef}
          maxHeight={maxHeight}
          pages={pages}
          embed={embed}
        />
      )}
    </div>
  );
}
