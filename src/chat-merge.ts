import type { ChatEntry, ChatResponse, WritingEvent } from "./types.ts";

/**
 * Merges an incremental `ChatResponse` (`fresh: false`, from `after` sync) into
 * the previously accumulated `ChatResponse` snapshot.
 *
 * - Replaces the entire snapshot whenever `next.fresh` is true, `prev` is null,
 *   or the pane / conversation changed.
 * - Otherwise replaces matching entry IDs in place and appends new entries,
 *   preserving the existing `before` cursor and updating `after` and metadata.
 */
export function mergeChatDelta(
  prev: ChatResponse | null,
  next: ChatResponse,
): ChatResponse {
  if (
    !prev ||
    next.fresh ||
    prev.pane.id !== next.pane.id ||
    prev.conversation !== next.conversation
  ) {
    return next;
  }

  let mergedEntries: ChatEntry[];
  if (next.entries.length === 0) {
    mergedEntries = prev.entries;
  } else {
    mergedEntries = [...prev.entries];
    const indexById = new Map<string, number>();
    for (let i = 0; i < mergedEntries.length; i++) {
      indexById.set(mergedEntries[i]!.id, i);
    }
    for (const entry of next.entries) {
      const existingIdx = indexById.get(entry.id);
      if (existingIdx !== undefined) {
        mergedEntries[existingIdx] = entry;
      } else {
        indexById.set(entry.id, mergedEntries.length);
        mergedEntries.push(entry);
      }
    }
  }

  return {
    ...next,
    fresh: true,
    before: prev.before,
    after: next.after ?? prev.after,
    entries: mergedEntries,
  };
}

/**
 * Prepends an older page (`GET /api/panes/:id/chat?before=...`) onto the
 * current accumulated `ChatResponse`, deduplicating by entry `id` (keeping the
 * newer entry when an id already exists) and updating the `before` cursor.
 */
export function prependOlderPage(
  prev: ChatResponse,
  older: ChatResponse,
): ChatResponse {
  if (prev.pane.id !== older.pane.id || prev.conversation !== older.conversation) {
    return prev;
  }

  const existingIds = new Set(prev.entries.map((entry) => entry.id));
  const uniqueOlder: ChatEntry[] = [];
  for (const entry of older.entries) {
    if (!existingIds.has(entry.id)) {
      existingIds.add(entry.id);
      uniqueOlder.push(entry);
    }
  }

  return {
    ...prev,
    before: older.before,
    entries: uniqueOlder.length > 0 ? [...uniqueOlder, ...prev.entries] : prev.entries,
  };
}

/**
 * Returns true once a finalized assistant `text` entry (or a subsequent `user`
 * turn) has appeared in `entries` after the anchor `afterId`.
 */
export function entriesHaveTextAfter(
  entries: readonly ChatEntry[],
  afterId: string | null,
): boolean {
  if (entries.length === 0) return false;
  if (afterId === null) {
    return entries.some((entry) => entry.type === "text");
  }
  const idx = entries.findIndex((entry) => entry.id === afterId);
  if (idx < 0) return false;
  for (let i = idx + 1; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.type === "text" || entry.type === "user") {
      return true;
    }
  }
  return false;
}

function normalizeForStreamMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Reconciles live streaming `WritingEvent` against the current finalized
 * transcript `ChatResponse`. Returns the streaming Markdown text to display, or
 * `null` once the finalized entry has arrived (preventing flicker / duplicate
 * flash).
 */
export function shouldShowStreamingText(
  writing: WritingEvent | null,
  chat: ChatResponse | null,
): string | null {
  if (!writing || !writing.text.trim()) return null;
  if (
    writing.conversation !== null &&
    chat?.conversation &&
    writing.conversation !== chat.conversation
  ) {
    return null;
  }

  const entries = chat?.entries ?? [];
  if (entriesHaveTextAfter(entries, writing.after)) {
    return null;
  }

  // Fallback when anchor id is no longer present (e.g. rewind/replace): suppress
  // if the latest entry is already a finalized text entry matching the streamed text.
  if (writing.after !== null && !entries.some((e) => e.id === writing.after)) {
    const last = entries.at(-1);
    if (last?.type === "text") {
      const normLast = normalizeForStreamMatch(last.text);
      const normStream = normalizeForStreamMatch(writing.text);
      if (
        normLast.length > 0 &&
        normStream.length > 0 &&
        (normLast === normStream ||
          normLast.startsWith(normStream) ||
          normStream.startsWith(normLast))
      ) {
        return null;
      }
    }
  }

  return writing.text;
}

/**
 * Returns true when `writing.compacts` applies to the active conversation.
 */
export function isCompactingActive(
  writing: WritingEvent | null,
  chat: ChatResponse | null,
): boolean {
  if (!writing?.compacts) return false;
  if (
    writing.conversation !== null &&
    chat?.conversation &&
    writing.conversation !== chat.conversation
  ) {
    return false;
  }
  return true;
}
