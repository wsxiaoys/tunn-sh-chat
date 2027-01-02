import type { ChatEntry, PaneStatus } from "../../src/types.ts";

export type PendingMessageState = "sending" | "queued" | "failed";
export type PendingMessageDelivery = "direct" | "queue";

export interface PendingMessage {
  id: string;
  paneId: string;
  text: string;
  sentAt: number;
  queuedAt?: number;
  idleSince?: number;
  delivery?: PendingMessageDelivery;
  baselineUserCount: number;
  state: PendingMessageState;
  error?: string;
  errorCode?: string;
  ignoredEntryIds?: readonly string[];
}

export interface PaneQueueState {
  status?: PaneStatus | null;
  queue?: readonly string[];
  queuedCount?: number;
}

export interface ReconcilePendingOptions extends PaneQueueState {
  fresh?: boolean;
  conversationChanged?: boolean;
  fallbackMs?: number;
  slashFallbackMs?: number;
}

export const STALE_QUEUED_MS = 30_000;
export const SLASH_COMMAND_QUEUED_MS = 4_000;

const TAIL_MATCH_WINDOW = 4;
const CLOCK_SKEW_GRACE_MS = 5_000;
const MIN_TRUNCATED_PREFIX_LEN = 3;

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

export function normalizeQueuedText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function normalizeText(value: string): string {
  return normalizeQueuedText(value);
}

/**
 * Match a terminal-truncated server queue entry (ending in `…` or `...`)
 * against the normalized fuller local pending message text.
 */
export function isTruncatedQueuePrefix(serverText: string, localText: string): boolean {
  const normServer = normalizeQueuedText(serverText);
  const normLocal = normalizeQueuedText(localText);
  if (!normServer || !normLocal) return false;
  const prefix = normServer.replace(/(?:…|\.{3})$/, "").trimEnd();
  if (prefix === normServer || prefix.length < MIN_TRUNCATED_PREFIX_LEN) {
    return false;
  }
  return normLocal.startsWith(prefix);
}

/**
 * Whether a server queue row matches a local pending message via exact
 * normalized equality or terminal-truncated prefix match.
 */
export function matchesQueuedText(serverText: string, localText: string): boolean {
  const normServer = normalizeQueuedText(serverText);
  const normLocal = normalizeQueuedText(localText);
  if (!normServer || !normLocal) return false;
  return normServer === normLocal || isTruncatedQueuePrefix(normServer, normLocal);
}

export function isPaneQueueActive(state?: PaneQueueState | null): boolean {
  if (!state) return false;
  return (
    state.status === "working" ||
    (state.queue?.length ?? 0) > 0 ||
    (state.queuedCount ?? 0) > 0
  );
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
  delivery?: PendingMessageDelivery,
): PendingMessage {
  return {
    id: id ?? `pending-${now}-${nextLocalId++}`,
    paneId,
    text,
    sentAt: now,
    baselineUserCount: countUserEntries(entries),
    state: "sending",
    ...(delivery !== undefined ? { delivery } : {}),
  };
}

export function setPendingDelivery(
  list: readonly PendingMessage[],
  id: string,
  delivery: PendingMessageDelivery,
): PendingMessage[] {
  return list.map((msg) =>
    msg.id === id
      ? {
          ...msg,
          delivery,
          idleSince: undefined,
        }
      : msg,
  );
}

export function markPendingQueued(
  list: readonly PendingMessage[],
  id: string,
  now?: number,
  delivery?: PendingMessageDelivery,
): PendingMessage[] {
  return list.map((msg) =>
    msg.id === id
      ? {
          ...msg,
          state: "queued",
          error: undefined,
          errorCode: undefined,
          idleSince: undefined,
          ...(now !== undefined ? { queuedAt: now } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
        }
      : msg,
  );
}

export function markPendingFailed(
  list: readonly PendingMessage[],
  id: string,
  error: string,
  errorCode?: string,
): PendingMessage[] {
  return list.map((msg) =>
    msg.id === id
      ? {
          ...msg,
          state: "failed",
          error,
          errorCode,
          idleSince: undefined,
        }
      : msg,
  );
}

/**
 * Mark a pending message as failed due to a 409 terminal-draft conflict and
 * remove any superseded prior draft-conflict pending bubbles on the same pane
 * so at most one active draft-conflict bubble remains paired with the bar.
 */
export function markPendingDraftConflict(
  list: readonly PendingMessage[],
  paneId: string,
  id: string,
  error: string,
  supersededIds?: ReadonlySet<string>,
): PendingMessage[] {
  const next: PendingMessage[] = [];
  for (const msg of list) {
    if (msg.id === id) {
      next.push({
        ...msg,
        state: "failed",
        error,
        errorCode: "draft",
        idleSince: undefined,
      });
      continue;
    }
    if (
      msg.paneId === paneId &&
      ((msg.state === "failed" && msg.errorCode === "draft") ||
        Boolean(supersededIds?.has(msg.id)))
    ) {
      continue;
    }
    next.push(msg);
  }
  return next;
}

/**
 * Remove any failed draft-conflict pending bubbles on a pane when a newer
 * send supersedes the previous draft conflict.
 */
export function dismissPaneDraftConflictPending(
  list: readonly PendingMessage[],
  paneId: string,
  conflictPendingId?: string | null,
): PendingMessage[] {
  return list.filter(
    (msg) =>
      msg.paneId !== paneId ||
      !(
        (msg.state === "failed" && msg.errorCode === "draft") ||
        (Boolean(conflictPendingId) && msg.id === conflictPendingId)
      ),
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
          idleSince: undefined,
          baselineUserCount,
          error: undefined,
          errorCode: undefined,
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

function getPendingExpirySince(msg: PendingMessage): number {
  if (msg.delivery === "queue") {
    return msg.idleSince ?? msg.queuedAt ?? msg.sentAt;
  }
  return msg.queuedAt ?? msg.sentAt;
}

export function getNextPendingExpiryDelay(
  list: readonly PendingMessage[],
  now = Date.now(),
  fallbackMs = STALE_QUEUED_MS,
  slashFallbackMs = SLASH_COMMAND_QUEUED_MS,
  isQueueActive?: (paneId: string) => boolean,
): number | null {
  let earliest: number | null = null;
  for (const msg of list) {
    if (msg.state !== "queued") continue;
    if (msg.delivery === "queue" && isQueueActive?.(msg.paneId)) continue;
    const since = getPendingExpirySince(msg);
    const remaining = Math.max(
      0,
      since + getPendingExpiryMs(msg, fallbackMs, slashFallbackMs) - now,
    );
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
  isQueueActive?: (paneId: string) => boolean,
): PendingMessage[] {
  let changed = false;
  const next: PendingMessage[] = [];
  for (const msg of list) {
    if (msg.state === "queued") {
      if (msg.delivery === "queue" && isQueueActive?.(msg.paneId)) {
        next.push(msg);
        continue;
      }
      const since = getPendingExpirySince(msg);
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
  const hasQueueContext =
    opts.status !== undefined || opts.queue !== undefined || opts.queuedCount !== undefined;
  const paneQueueActive = isPaneQueueActive(opts);
  const serverQueue = opts.queue ?? [];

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

    // Auto-promote a direct pending message into delivery:"queue" if the server queue
    // already contains a matching entry, preventing duplicate Timeline + Queue Strip items.
    let updatedMsg = msg;
    if (
      updatedMsg.delivery !== "queue" &&
      serverQueue.length > 0 &&
      serverQueue.some((q) => matchesQueuedText(q, updatedMsg.text))
    ) {
      updatedMsg = {
        ...updatedMsg,
        delivery: "queue",
        idleSince: undefined,
      };
    }

    // 4. Safe fallback expiry if a delivered message was transformed out of user entries.
    //    For queued-delivery messages, pause expiry while the pane is actively working
    //    or reporting a non-empty queue so long agent turns never drop queued items mid-turn.
    if (updatedMsg.delivery === "queue") {
      if (hasQueueContext && paneQueueActive) {
        if (updatedMsg.idleSince !== undefined) {
          updatedMsg = { ...updatedMsg, idleSince: undefined };
        }
        next.push(updatedMsg);
        continue;
      }
      if (updatedMsg.state === "queued") {
        const expiryMs = getPendingExpiryMs(updatedMsg, fallbackMs, slashFallbackMs);
        if (hasQueueContext) {
          const idleSince = updatedMsg.idleSince ?? now;
          if (now - idleSince >= expiryMs) {
            continue;
          }
          if (updatedMsg.idleSince !== idleSince) {
            updatedMsg = { ...updatedMsg, idleSince };
          }
        } else {
          const since = getPendingExpirySince(updatedMsg);
          if (now - since >= expiryMs) {
            continue;
          }
        }
      }
      next.push(updatedMsg);
      continue;
    }

    const expiryMs = getPendingExpiryMs(updatedMsg, fallbackMs, slashFallbackMs);
    const queuedSince = updatedMsg.queuedAt ?? updatedMsg.sentAt;
    if (updatedMsg.state === "queued" && now - queuedSince >= expiryMs) {
      continue;
    }

    next.push(updatedMsg);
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
