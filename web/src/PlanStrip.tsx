import { useState } from "react";
import type { ChatPlan, ChatPlanStep } from "../../src/types.ts";
import { CheckIcon, ChecklistIcon, ChevronIcon, CircleIcon, SpinnerIcon } from "./Icons.tsx";

type PlanStepKind = "done" | "active" | "pending";

export function classifyPlanStepState(state: string): PlanStepKind {
  const normalized = state.trim().toLowerCase();
  if (normalized === "done" || normalized === "completed") return "done";
  if (normalized === "now" || normalized === "in_progress" || normalized === "active") {
    return "active";
  }
  return "pending";
}

export function shouldRenderPlanStrip(plan: ChatPlan | null | undefined): boolean {
  if (!plan?.steps || plan.steps.length === 0) return false;
  return plan.steps.some((step) => classifyPlanStepState(step.state) !== "done");
}

function StepStateIcon({ kind }: { kind: PlanStepKind }) {
  switch (kind) {
    case "done":
      return <CheckIcon size={13} />;
    case "active":
      return <SpinnerIcon size={13} />;
    case "pending":
      return <CircleIcon size={12} />;
  }
}

export function PlanStrip({ plan }: { plan: ChatPlan }) {
  const [open, setOpen] = useState(false);

  if (!plan.steps || plan.steps.length === 0) return null;

  const classified: Array<{ step: ChatPlanStep; kind: PlanStepKind }> = plan.steps.map((step) => ({
    step,
    kind: classifyPlanStepState(step.state),
  }));

  const doneCount = classified.filter((item) => item.kind === "done").length;
  const totalCount = classified.length;
  if (doneCount === totalCount) return null;
  const activeStep =
    classified.find((item) => item.kind === "active")?.step ??
    classified.find((item) => item.kind === "pending")?.step ??
    null;

  return (
    <div className="plan-dock">
      <div className={`plan-strip${open ? " open" : ""}`}>
        <button
          type="button"
          className="plan-strip-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <ChecklistIcon size={14} className="plan-strip-icon" />
          <span className="plan-strip-label">
            Plan · {doneCount}/{totalCount} done
          </span>
          {!open && activeStep && (
            <span className="plan-strip-preview">· {activeStep.title}</span>
          )}
          <span className="plan-strip-right">
            <ChevronIcon open={open} size={13} />
          </span>
        </button>

        {open && (
          <div className="plan-list" role="list">
            {classified.map(({ step, kind }, idx) => (
              <div key={`${idx}-${step.title}`} role="listitem" className={`plan-step ${kind}`}>
                <span className={`plan-step-icon ${kind}`} aria-hidden="true">
                  <StepStateIcon kind={kind} />
                </span>
                <span className="plan-step-title">{step.title}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
