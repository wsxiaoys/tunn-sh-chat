import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatPlan } from "../src/types.ts";
import {
  buildGoingChipModel,
  classifyPlanStepState,
  GoingChips,
  GoingPopoverContent,
  summarizePlan,
} from "../web/src/Going.tsx";

describe("Plan classification and Going integration", () => {
  it("classifies done, active, and pending step states accurately", () => {
    expect(classifyPlanStepState("done")).toBe("done");
    expect(classifyPlanStepState("completed")).toBe("done");
    expect(classifyPlanStepState(" DONE ")).toBe("done");
    expect(classifyPlanStepState("now")).toBe("active");
    expect(classifyPlanStepState("in_progress")).toBe("active");
    expect(classifyPlanStepState("active")).toBe("active");
    expect(classifyPlanStepState("open")).toBe("pending");
    expect(classifyPlanStepState("pending")).toBe("pending");
  });

  it("hides Going chip when plan is empty or missing", () => {
    expect(summarizePlan(null).totalCount).toBe(0);
    expect(summarizePlan(undefined).totalCount).toBe(0);
    expect(summarizePlan({ steps: [] }).totalCount).toBe(0);
    expect(buildGoingChipModel({ plan: { steps: [] } }).visible).toBe(false);
    expect(
      renderToStaticMarkup(
        React.createElement(GoingChips, {
          plan: { steps: [] },
          goingOpen: false,
          pagesOpen: false,
          onToggleGoing: () => {},
          onTogglePages: () => {},
        }),
      ),
    ).toBe("");
  });

  it("renders muted Plan chip when all steps are done and active chip when work remains", () => {
    const allDone: ChatPlan = {
      steps: [
        { title: "Inspect code", state: "done" },
        { title: "Apply fix", state: "completed" },
        { title: "Run tests", state: " DONE " },
      ],
    };
    const doneModel = buildGoingChipModel({ plan: allDone });
    expect(doneModel.visible).toBe(true);
    expect(doneModel.tone).toBe("muted");
    expect(doneModel.plan.allDone).toBe(true);

    const inProgress: ChatPlan = {
      steps: [
        { title: "Inspect code", state: "done" },
        { title: "Implement fix", state: "now" },
        { title: "Verify build", state: "open" },
      ],
    };
    const activeModel = buildGoingChipModel({ plan: inProgress });
    expect(activeModel.visible).toBe(true);
    expect(activeModel.tone).toBe("active");

    const chipHtml = renderToStaticMarkup(
      React.createElement(GoingChips, {
        plan: inProgress,
        goingOpen: false,
        pagesOpen: false,
        onToggleGoing: () => {},
        onTogglePages: () => {},
      }),
    );
    expect(chipHtml).toContain("going-chip is-active");
    expect(chipHtml).toContain("Plan </span>1/3");
    expect(chipHtml).toContain("· Implement fix");

    const popoverHtml = renderToStaticMarkup(
      React.createElement(GoingPopoverContent, {
        plan: inProgress,
        onInspectHelper: () => {},
      }),
    );
    expect(popoverHtml).toContain("1/3 done");
    expect(popoverHtml).toContain("going-plan-bar");
    expect(popoverHtml).toContain("Inspect code");
    expect(popoverHtml).toContain("Implement fix");
    expect(popoverHtml).toContain("Verify build");
  });
});
