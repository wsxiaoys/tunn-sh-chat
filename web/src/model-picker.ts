import type { ChatRuns, ModelChoiceItem } from "../../src/types.ts";

function only<T>(items: readonly T[]): T | null {
  return items.length === 1 ? items[0]! : null;
}

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Resolve which entry in `models` corresponds to `runs.model`.
 * Matches by exact id (case-insensitive), provider-qualified suffix (`provider/id`),
 * exact display name (case-insensitive), and finally unique normalized slug match.
 */
export function findActiveModel(
  models: readonly ModelChoiceItem[],
  runs?: ChatRuns,
): ModelChoiceItem | null {
  const current = runs?.model;
  if (!current || models.length === 0) return null;

  const runId = current.id.trim().toLowerCase();
  const runName = current.name.trim().toLowerCase();

  if (runId) {
    const byId = models.find((m) => m.id.toLowerCase() === runId);
    if (byId) return byId;
  }

  const bySuffix = runId
    ? models.filter((m) => m.id.toLowerCase().endsWith(`/${runId}`))
    : [];

  const byName = only(
    models.filter((m) => {
      const mName = m.name.toLowerCase();
      return (runName && mName === runName) || (runId && mName === runId);
    }),
  );

  if (bySuffix.length > 0) {
    if (byName && byName !== bySuffix[0]) return null;
    return only(bySuffix);
  }
  if (byName) return byName;

  if (runName) {
    const byIdFromName = models.find((m) => m.id.toLowerCase() === runName);
    if (byIdFromName) return byIdFromName;
  }

  const idSlug = normalizeSlug(current.id);
  const nameSlug = normalizeSlug(current.name);
  return only(
    models.filter((m) => {
      const mIdSlug = normalizeSlug(m.id);
      const mNameSlug = normalizeSlug(m.name);
      return (
        (idSlug !== "" && (mIdSlug === idSlug || mNameSlug === idSlug)) ||
        (nameSlug !== "" && (mIdSlug === nameSlug || mNameSlug === nameSlug))
      );
    }),
  );
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  off: "Off",
  minimal: "Minimal",
  "extra-low": "Extra low",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  "extra-high": "Extra high",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

export function formatEffortLabel(effort: string): string {
  const trimmed = effort.trim();
  if (!trimmed) return "";
  const key = trimmed.toLowerCase();
  const mapped = EFFORT_LABELS[key];
  if (mapped) return mapped;
  const words = trimmed.replace(/[_-]+/g, " ").trim();
  if (!words) return trimmed;
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}
