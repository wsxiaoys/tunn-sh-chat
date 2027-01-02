/*
 * Adapted from ovis-sh/ovis (MIT License, Copyright (c) 2026 devswha)
 * Upstream: https://github.com/ovis-sh/ovis
 * Paths:    apps/web/client/chat/rows.ts, apps/web/client/chat/turns.ts
 * Commit:   2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2
 */

export interface KeyedWorkBlockLike {
  readonly kind: "entry" | "work";
  readonly key: string;
  readonly entries?: readonly { readonly id: string }[];
  readonly entry?: { readonly id: string };
}

/**
 * Keep a work block's React key stable when earlier steps are prepended onto it
 * (e.g., via "Load earlier messages"), adapted from `steady()` in Ovis `rows.ts`.
 */
export function stabilizeWorkBlockKeys<T extends KeyedWorkBlockLike>(
  blocks: readonly T[],
  names: Map<string, string>,
): T[] {
  return blocks.map((block) => {
    if (block.kind !== "work" || !block.entries || block.entries.length === 0) {
      return block;
    }
    const matched = block.entries.find(({ id }) => names.has(id));
    const remembered = matched ? names.get(matched.id) : undefined;
    const keptEntry = remembered
      ? block.entries.find((step) => step.id === remembered)
      : undefined;
    const stableId = keptEntry ? keptEntry.id : block.entries[0]!.id;
    names.set(block.entries[0]!.id, stableId);
    const nextKey = `work-${stableId}`;
    return nextKey === block.key ? block : { ...block, key: nextKey };
  });
}
