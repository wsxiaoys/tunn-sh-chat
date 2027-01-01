import type { ChatEntry } from "../../src/types.ts";

export type PendingMessageState = "sending" | "queued" | "failed";

export interface PendingMessage {
  id: string;
  paneId: string;
  text: string;
  sentAt: number;
  baselineUserCount: number;
  state: PendingMessageState;
  error?: string;
  ignoredEntryIds?: readonly string[];
}

const DEFAULT_FALLBACK_MS = 30_000;
const TAIL_MATCH_WINDOW = 4;
const CLOCK_SKEW_GRACE_MS = 5_000;

let nextLocalId = 1;

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function countUserEntries(entries: readonly ChatEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.type === "user") count++;
  }
  return count;
}

export function createPendingMessage(
  paneId: string,
  text: string,
  entries: readonly ChatEntry[],
  now = Date.now(),
  id?: string,
): PendingMessage {
  return {
    id: id ?? `pending-${now}-${nextLocalId++}`,
    paneId,
    text,
    sentAt: now,
    baselineUserCount: countUserEntries(entries),
    state: "sending",
  };
}

export function markPendingQueued(
  list: readonly PendingMessage[],
  id: string,
): PendingMessage[] {
  return list.map((msg) =>
    msg.id === id ? { ...msg, state: "queued", error: undefined } : msg,
  );
}

export function markPendingFailed(
  list: readonly PendingMessage[],
  id: string,
  error: string,
): PendingMessage[] {
  return list.map((msg) =>
    msg.id === id ? { ...msg, state: "failed", error } : msg,
  );
}

export function markPendingRetrying(
  list: readonly PendingMessage[],
  id: string,
  entries: readonly ChatEntry[],
  now = Date.now(),
): PendingMessage[] {
  const baselineUserCount = countUserEntries(entries);
  return list.map((msg) =>
    msg.id === id
      ? {
          ...msg,
          state: "sending",
          sentAt: now,
          baselineUserCount,
          error: undefined,
          ignoredEntryIds: undefined,
        }
      : msg,
  );
}

export function dismissPendingMessage(
  list: readonly PendingMessage[],
  id: string,
): PendingMessage[] {
  return list.filter((msg) => msg.id !== id);
}

export function getPendingForPane(
  list: readonly PendingMessage[],
  paneId: string | null,
): PendingMessage[] {
  if (!paneId) return [];
  return list.filter((msg) => msg.paneId === paneId);
}

export function reconcilePendingMessages(
  list: readonly PendingMessage[],
  paneId: string,
  entries: readonly ChatEntry[],
  now = Date.now(),
  fallbackMs = DEFAULT_FALLBACK_MS,
): PendingMessage[] {
  if (list.length === 0) return [];

  const userEntries = entries.filter(
    (entry): entry is Extract<ChatEntry, { type: "user" }> => entry.type === "user",
  );
  const consumed = new Set<number>();
  const consumedIds: string[] = [];
  const tailStart = Math.max(0, userEntries.length - TAIL_MATCH_WINDOW);

  const next: PendingMessage[] = [];
  for (const msg of list) {
    if (msg.paneId !== paneId) {
      next.push(msg);
      continue;
    }

    const ignored = msg.ignoredEntryIds ? new Set(msg.ignoredEntryIds) : null;
    const isTaken = (idx: number): boolean =>
      consumed.has(idx) || (ignored !== null && ignored.has(userEntries[idx]!.id));

    const want = normalizeText(msg.text);
    let matchedIndex = -1;

    if (msg.state === "failed") {
      // Reconcile a failed pending message only if an exact normalized text match
      // lands as a new user entry at/after baseline with a compatible timestamp.
      for (let i = msg.baselineUserCount; i < userEntries.length; i++) {
        if (isTaken(i)) continue;
        const entry = userEntries[i]!;
        const timeOk = entry.at === null || entry.at >= msg.sentAt - CLOCK_SKEW_GRACE_MS;
        if (timeOk && normalizeText(entry.text) === want) {
          matchedIndex = i;
          break;
        }
      }
      if (matchedIndex !== -1) {
        consumed.add(matchedIndex);
        consumedIds.push(userEntries[matchedIndex]!.id);
        continue;
      }
      next.push(msg);
      continue;
    }

    // 1. Exact text match in user entries arriving after pre-send baseline
    for (let i = msg.baselineUserCount; i < userEntries.length; i++) {
      if (isTaken(i)) continue;
      if (normalizeText(userEntries[i]!.text) === want) {
        matchedIndex = i;
        break;
      }
    }

    // 2. Exact text match near tail of user entries (guards against baseline drift)
    if (matchedIndex === -1) {
      for (let i = tailStart; i < userEntries.length; i++) {
        if (isTaken(i)) continue;
        const entry = userEntries[i]!;
        const timeOk = entry.at === null || entry.at >= msg.sentAt - CLOCK_SKEW_GRACE_MS;
        if (timeOk && normalizeText(entry.text) === want) {
          matchedIndex = i;
          break;
        }
      }
    }

    // 3. Once delivered (queued), accept any new user entry after baseline
    //    (covers agents that reformat or annotate user prompt text in transcripts)
    if (matchedIndex === -1 && msg.state === "queued") {
      for (let i = msg.baselineUserCount; i < userEntries.length; i++) {
        if (isTaken(i)) continue;
        matchedIndex = i;
        break;
      }
    }

    if (matchedIndex !== -1) {
      consumed.add(matchedIndex);
      consumedIds.push(userEntries[matchedIndex]!.id);
      continue;
    }

    // 4. Safe fallback expiry if a delivered message was transformed out of user entries
    if (msg.state === "queued" && now - msg.sentAt >= fallbackMs) {
      continue;
    }

    next.push(msg);
  }

  if (consumed.size === 0) return next;

  // Advance baseline and remember consumed entry IDs on remaining in-flight messages
  // for this pane so subsequent SSE ticks cannot re-match already-reconciled entries.
  return next.map((msg) => {
    if (msg.paneId !== paneId) return msg;
    let nextBaseline = msg.baselineUserCount;
    while (consumed.has(nextBaseline)) {
      nextBaseline++;
    }
    const mergedIds = msg.ignoredEntryIds
      ? Array.from(new Set([...msg.ignoredEntryIds, ...consumedIds]))
      : [...consumedIds];
    return {
      ...msg,
      baselineUserCount: nextBaseline,
      ignoredEntryIds: mergedIds,
    };
  });
}
