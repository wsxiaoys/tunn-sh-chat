import type { ChatEntry } from "../../src/types.ts";

export type PendingMessageState = "sending" | "queued" | "failed";

export interface PendingMessage {
  id: string;
  paneId: string;
  text: string;
  sentAt: number;
  queuedAt?: number;
  baselineUserCount: number;
  state: PendingMessageState;
  error?: string;
  ignoredEntryIds?: readonly string[];
}

export interface ReconcilePendingOptions {
  fresh?: boolean;
  conversationChanged?: boolean;
  fallbackMs?: number;
  slashFallbackMs?: number;
}

export const STALE_QUEUED_MS = 30_000;
export const SLASH_COMMAND_QUEUED_MS = 4_000;

const TAIL_MATCH_WINDOW = 4;
const CLOCK_SKEW_GRACE_MS = 5_000;

export function isSlashCommandText(text: string): boolean {
  return text.trimStart().startsWith("/");
}

export function getPendingExpiryMs(
  msg: PendingMessage,
  fallbackMs = STALE_QUEUED_MS,
  slashFallbackMs = SLASH_COMMAND_QUEUED_MS,
): number {
  return isSlashCommandText(msg.text) ? slashFallbackMs : fallbackMs;
}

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
  now?: number,
): PendingMessage[] {
  return list.map((msg) =>
    msg.id === id
      ? {
          ...msg,
          state: "queued",
          error: undefined,
          ...(now !== undefined ? { queuedAt: now } : {}),
        }
      : msg,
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
          queuedAt: undefined,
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

export function getNextPendingExpiryDelay(
  list: readonly PendingMessage[],
  now = Date.now(),
  fallbackMs = STALE_QUEUED_MS,
  slashFallbackMs = SLASH_COMMAND_QUEUED_MS,
): number | null {
  let earliest: number | null = null;
  for (const msg of list) {
    if (msg.state !== "queued") continue;
    const since = msg.queuedAt ?? msg.sentAt;
    const remaining = Math.max(0, since + getPendingExpiryMs(msg, fallbackMs, slashFallbackMs) - now);
    if (earliest === null || remaining < earliest) {
      earliest = remaining;
    }
  }
  return earliest;
}

export function pruneExpiredPendingMessages(
  list: readonly PendingMessage[],
  now = Date.now(),
  fallbackMs = STALE_QUEUED_MS,
  slashFallbackMs = SLASH_COMMAND_QUEUED_MS,
): PendingMessage[] {
  let changed = false;
  const next: PendingMessage[] = [];
  for (const msg of list) {
    if (msg.state === "queued") {
      const since = msg.queuedAt ?? msg.sentAt;
      if (now - since >= getPendingExpiryMs(msg, fallbackMs, slashFallbackMs)) {
        changed = true;
        continue;
      }
    }
    next.push(msg);
  }
  return changed ? next : [...list];
}

export function reconcilePendingMessages(
  list: readonly PendingMessage[],
  paneId: string,
  entries: readonly ChatEntry[],
  now = Date.now(),
  fallbackOrOptions: number | ReconcilePendingOptions = STALE_QUEUED_MS,
): PendingMessage[] {
  if (list.length === 0) return [];

  const opts: ReconcilePendingOptions =
    typeof fallbackOrOptions === "number"
      ? { fallbackMs: fallbackOrOptions }
      : fallbackOrOptions;
  const fallbackMs = opts.fallbackMs ?? STALE_QUEUED_MS;
  const slashFallbackMs = opts.slashFallbackMs ?? Math.min(fallbackMs, SLASH_COMMAND_QUEUED_MS);
  const freshEmpty = Boolean(opts.fresh) && entries.length === 0;
  const conversationChanged = Boolean(opts.conversationChanged);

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
      // On conversation reset or fresh empty session, drop stale failures from the previous session.
      if (conversationChanged || freshEmpty) {
        continue;
      }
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

    // Delivered slash commands (e.g. /clear, /new) emit no user transcript entry when
    // they reset the session into a fresh empty snapshot or a new conversation.
    if (
      msg.state === "queued" &&
      isSlashCommandText(msg.text) &&
      (freshEmpty || conversationChanged)
    ) {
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

    // 3b. Merged-turn match: when an agent coalesces two queued prompts into a single
    //     combined user transcript entry, the first pending message consumes that entry;
    //     reconcile remaining non-failed messages contained inside a strictly longer
    //     recent user entry while respecting baseline/timestamp bounds.
    if (matchedIndex === -1 && want.length > 0) {
      const scanStart = Math.min(msg.baselineUserCount, tailStart);
      for (let i = scanStart; i < userEntries.length; i++) {
        const entry = userEntries[i]!;
        const timeOk =
          entry.at !== null
            ? entry.at >= msg.sentAt - CLOCK_SKEW_GRACE_MS
            : consumed.has(i) || (ignored !== null && ignored.has(entry.id));
        if (i < msg.baselineUserCount && !timeOk) continue;
        const entryNorm = normalizeText(entry.text);
        if (entryNorm.length > want.length && entryNorm.includes(want)) {
          matchedIndex = i;
          break;
        }
      }
    }

    if (matchedIndex !== -1) {
      if (!consumed.has(matchedIndex)) {
        consumed.add(matchedIndex);
        consumedIds.push(userEntries[matchedIndex]!.id);
      }
      continue;
    }

    // 4. Safe fallback expiry if a delivered message was transformed out of user entries
    const expiryMs = getPendingExpiryMs(msg, fallbackMs, slashFallbackMs);
    const queuedSince = msg.queuedAt ?? msg.sentAt;
    if (msg.state === "queued" && now - queuedSince >= expiryMs) {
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
