/*
 * Adapted from ovis-sh/ovis (MIT License, Copyright (c) 2026 devswha)
 * Upstream: https://github.com/ovis-sh/ovis
 * Paths:    apps/web/client/chat/rows.ts, apps/web/client/chat/turns.ts
 * Commit:   2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2
 */

import type { ChatEntry } from "../../src/types.ts";
import { isAskToolName } from "./ovis-did.ts";

/** After 30 minutes without an entry, assume the prior turn ended even without a closing marker. */
export const TURN_SILENT_CUTOFF_MS = 30 * 60_000;

/**
 * Role of an entry with respect to conversation turns:
 * - `"begins"`: starts a new turn (user message, shell output, or resting session/task wake)
 * - `"during"`: user message sent while the agent was mid-turn
 * - `"woken"`: agent resumed work after a previous `ends: true` response without a user message
 * - `null`: continues the current turn
 */
export type TurnBoundaryRole = "begins" | "during" | "woken" | null;

/** Entry originated by a person (user message or user-run shell command output). */
export const isPersonsEntry = (entry: ChatEntry): boolean =>
  entry.type === "user" || (entry.type === "note" && entry.of === "output");

/** Non-failing aside note emitted alongside a turn (summary, recap, or generic info note). */
export const isAsideNote = (entry: ChatEntry): boolean =>
  entry.type === "note" &&
  !entry.failed &&
  (entry.of === undefined || entry.of === "summary" || entry.of === "recap");

/** Note indicating an incoming inter-session or background task message. */
export const isTurnStarterNote = (entry: ChatEntry): boolean =>
  entry.type === "note" && (entry.of === "session" || entry.of === "task");

/** Note indicating an explicit turn interruption or unexpected termination. */
export const isCutNote = (entry: ChatEntry): boolean =>
  entry.type === "note" && (entry.of === "stop" || entry.of === "cut");

/** Whether an entry represents agent work, response, stop, or failure. */
export const isDoneEntry = (entry: ChatEntry): boolean =>
  entry.type === "tool" ||
  entry.type === "thinking" ||
  entry.type === "text" ||
  (entry.type === "note" && (entry.of === "stop" || entry.of === "cut" || entry.failed === true));

/** Whether a turn whose last agent entry is `last` is considered complete/rested. */
export const isOverEntry = (last: ChatEntry): boolean =>
  (last.type === "text" && !last.update) || last.type === "note";

/** Whether the agent appears to have been cut off between `last` and `next`. */
export const isCutBetween = (last: ChatEntry, next: ChatEntry): boolean =>
  (last.type === "tool" && last.ok === null) ||
  (next.at !== null &&
    last.at !== null &&
    Number.isFinite(next.at) &&
    Number.isFinite(last.at) &&
    next.at - last.at > TURN_SILENT_CUTOFF_MS);

/** Whether an entry is a tool call asking the user a question. */
export const isAskEntry = (entry: ChatEntry): boolean =>
  entry.type === "tool" && isAskToolName(entry.name);

/**
 * Classify each entry with its turn boundary role (`heard` in upstream Ovis `rows.ts`).
 * `begun`: true when the start of the conversation is included in `entries`.
 */
export function classifyTurnEntries(
  entries: readonly ChatEntry[],
  begun = true,
): Array<[ChatEntry, TurnBoundaryRole]> {
  const result: Array<[ChatEntry, TurnBoundaryRole]> = [];
  let did: ChatEntry | null = null;
  let whole = begun;
  let goes = false;

  for (const entry of entries) {
    const own = isPersonsEntry(entry);
    const rested: boolean = did ? isOverEntry(did) : !goes;
    const role: TurnBoundaryRole = own
      ? rested || (did !== null && isCutBetween(did, entry))
        ? "begins"
        : "during"
      : isTurnStarterNote(entry)
        ? rested && (did !== null || whole)
          ? "begins"
          : null
        : did?.type === "text" && did.ends && isDoneEntry(entry) && entry.type !== "note"
          ? "woken"
          : null;

    if (role !== null) {
      whole = true;
      goes = role === "during";
    }
    if (isDoneEntry(entry)) {
      did = entry;
    } else if (role !== null) {
      did = null;
    }
    result.push([entry, role]);
  }

  return result;
}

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

/** Whether a block contains an entry with the given id (adapted from `isIn()` in Ovis `turns.ts`). */
export function blockContainsEntryId(block: KeyedWorkBlockLike, entryId: string): boolean {
  if (block.kind === "work") {
    return block.entries?.some((entry) => entry.id === entryId) ?? false;
  }
  return block.entry?.id === entryId;
}
