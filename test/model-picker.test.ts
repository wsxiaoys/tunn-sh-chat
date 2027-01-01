import { describe, expect, it } from "bun:test";
import type { ModelChoiceItem } from "../src/types.ts";
import { findActiveModel, formatEffortLabel } from "../web/src/model-picker.ts";

const MODELS: ModelChoiceItem[] = [
  { id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], usual: "high" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], usual: "medium" },
  { id: "anthropic/claude-sonnet-4-6", name: "Sonnet 4.6", efforts: ["low", "medium", "high"], usual: null },
  { id: "gpt-5.4", name: "GPT-5.4", efforts: ["minimal", "low", "medium", "high", "xhigh"], usual: "high" },
];

describe("findActiveModel", () => {
  it("matches by exact id case-insensitively", () => {
    expect(findActiveModel(MODELS, { model: { id: "GPT-5.4", name: "GPT-5.4" } })?.id).toBe("gpt-5.4");
    expect(findActiveModel(MODELS, { model: { id: "gemini-4-neon", name: "other" } })?.id).toBe("gemini-4-neon");
  });

  it("matches provider-qualified suffix when unambiguous", () => {
    expect(
      findActiveModel(MODELS, { model: { id: "claude-sonnet-4-6", name: "claude-sonnet-4-6" } })?.id,
    ).toBe("anthropic/claude-sonnet-4-6");

    const ambiguous: ModelChoiceItem[] = [
      { id: "anthropic/claude-sonnet-4-6", name: "Anthropic Sonnet", efforts: [], usual: null },
      { id: "openrouter/claude-sonnet-4-6", name: "OpenRouter Sonnet", efforts: [], usual: null },
    ];
    expect(
      findActiveModel(ambiguous, { model: { id: "claude-sonnet-4-6", name: "Unknown" } }),
    ).toBeNull();
  });

  it("matches by display name case-insensitively (e.g. agy screen readout)", () => {
    expect(
      findActiveModel(MODELS, { model: { id: "Gemini Neon", name: "Gemini Neon" } })?.id,
    ).toBe("gemini-4-neon");
    expect(
      findActiveModel(MODELS, { model: { id: "unknown", name: "sonnet 4.6" } })?.id,
    ).toBe("anthropic/claude-sonnet-4-6");
  });

  it("matches by normalized slug when id and display formatting differ", () => {
    expect(
      findActiveModel(MODELS, { model: { id: "Gemini 4 Carbon", name: "Gemini 4 Carbon" } })?.id,
    ).toBe("gemini-4-carbon");
  });

  it("returns null when runs or models are missing or unmatched", () => {
    expect(findActiveModel(MODELS, undefined)).toBeNull();
    expect(findActiveModel([], { model: { id: "gpt-5.4", name: "GPT-5.4" } })).toBeNull();
    expect(findActiveModel(MODELS, { model: { id: "llama-9", name: "Llama 9" } })).toBeNull();
  });
});

describe("formatEffortLabel", () => {
  it("formats known and generic effort levels cleanly", () => {
    expect(formatEffortLabel("xhigh")).toBe("XHigh");
    expect(formatEffortLabel("extra-low")).toBe("Extra low");
    expect(formatEffortLabel("high")).toBe("High");
    expect(formatEffortLabel("medium")).toBe("Medium");
    expect(formatEffortLabel("low")).toBe("Low");
    expect(formatEffortLabel("minimal")).toBe("Minimal");
    expect(formatEffortLabel("max")).toBe("Max");
    expect(formatEffortLabel("ultra")).toBe("Ultra");
    expect(formatEffortLabel("none")).toBe("None");
    expect(formatEffortLabel("off")).toBe("Off");
    expect(formatEffortLabel("custom-tier")).toBe("Custom tier");
    expect(formatEffortLabel("  ")).toBe("");
  });
});
