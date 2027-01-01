import { describe, expect, it } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatPlan } from "../src/types.ts";
import {
  classifyPlanStepState,
  PlanStrip,
  shouldRenderPlanStrip,
} from "../web/src/PlanStrip.tsx";

describe("PlanStrip visibility and rendering", () => {
  it("hides PlanStrip (returns null) when all steps are done or completed", () => {
    const allDone: ChatPlan = {
      steps: [
        { title: "Inspect code", state: "done" },
        { title: "Apply fix", state: "completed" },
        { title: "Run tests", state: " DONE " },
      ],
    };

    expect(shouldRenderPlanStrip(allDone)).toBe(false);
    expect(renderToStaticMarkup(React.createElement(PlanStrip, { plan: allDone }))).toBe("");
  });

  it("hides PlanStrip when plan is empty or missing", () => {
    expect(shouldRenderPlanStrip(null)).toBe(false);
    expect(shouldRenderPlanStrip(undefined)).toBe(false);
    expect(shouldRenderPlanStrip({ steps: [] })).toBe(false);
    expect(renderToStaticMarkup(React.createElement(PlanStrip, { plan: { steps: [] } }))).toBe("");
  });

  it("renders PlanStrip whenever at least one step is active or pending", () => {
    const inProgress: ChatPlan = {
      steps: [
        { title: "Inspect code", state: "done" },
        { title: "Implement fix", state: "now" },
        { title: "Verify build", state: "open" },
      ],
    };

    expect(classifyPlanStepState("now")).toBe("active");
    expect(classifyPlanStepState("open")).toBe("pending");
    expect(shouldRenderPlanStrip(inProgress)).toBe(true);

    const html = renderToStaticMarkup(React.createElement(PlanStrip, { plan: inProgress }));
    expect(html).toContain('class="plan-dock"');
    expect(html).toContain("Plan · 1/3 done");
    expect(html).toContain("· Implement fix");

    const pendingOnly: ChatPlan = {
      steps: [
        { title: "Step 1", state: "done" },
        { title: "Step 2", state: "pending" },
      ],
    };
    expect(shouldRenderPlanStrip(pendingOnly)).toBe(true);
    const pendingHtml = renderToStaticMarkup(React.createElement(PlanStrip, { plan: pendingOnly }));
    expect(pendingHtml).toContain("Plan · 1/2 done");
    expect(pendingHtml).toContain("· Step 2");
  });
});
