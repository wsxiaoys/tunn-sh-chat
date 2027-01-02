import {
  isTruncatedQueuePrefix,
  normalizeQueuedText,
  type PendingMessage,
} from "./pending-messages.ts";

export const MAX_VISIBLE_QUEUED_ROWS = 3;

export type QueueStripRowStatus = "queued" | "sending" | "conflict" | "failed";

export interface QueueStripRow {
  key: string;
  text: string;
  status: QueueStripRowStatus;
  pendingId?: string;
  error?: string;
}

export interface BuildQueueStripInput {
  serverQueue?: readonly string[];
  serverQueuedCount?: number;
  localQueued?: readonly PendingMessage[];
  draftConflictPendingId?: string | null;
}

export interface QueueStripModel {
  visible: boolean;
  compact: boolean;
  title: string;
  totalQueuedCount: number;
  unknownCount: number;
  queuedRows: QueueStripRow[];
  failedRows: QueueStripRow[];
  visibleRows: QueueStripRow[];
  hiddenQueuedCount: number;
}

interface ServerQueueSlot {
  rawText: string;
  displayText: string;
  matched: boolean;
  pendingId?: string;
}

export function buildQueueStripModel(input: BuildQueueStripInput): QueueStripModel {
  const cleanServerQueue = (input.serverQueue ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const cleanServerCount = Math.max(
    cleanServerQueue.length,
    typeof input.serverQueuedCount === "number" && Number.isFinite(input.serverQueuedCount)
      ? Math.max(0, Math.floor(input.serverQueuedCount))
      : 0,
  );
  const localQueued = input.localQueued ?? [];
  const draftConflictPendingId = input.draftConflictPendingId ?? null;

  const slots: ServerQueueSlot[] = cleanServerQueue.map((rawText) => ({
    rawText,
    displayText: rawText,
    matched: false,
  }));

  const matchedLocalIds = new Set<string>();

  // Pass 1: exact normalized matches take precedence over prefix matches.
  for (const msg of localQueued) {
    if (msg.state !== "queued") continue;
    const normLocal = normalizeQueuedText(msg.text);
    if (!normLocal) continue;
    for (const slot of slots) {
      if (slot.matched) continue;
      if (normalizeQueuedText(slot.rawText) === normLocal) {
        slot.matched = true;
        slot.pendingId = msg.id;
        const localTrimmed = msg.text.trim();
        if (localTrimmed.length > 0) {
          slot.displayText = localTrimmed;
        }
        matchedLocalIds.add(msg.id);
        break;
      }
    }
  }

  // Pass 2: match terminal-truncated server rows (ending in … or ...) and prefer fuller local text.
  for (const msg of localQueued) {
    if (msg.state !== "queued" || matchedLocalIds.has(msg.id)) continue;
    for (const slot of slots) {
      if (slot.matched) continue;
      if (isTruncatedQueuePrefix(slot.rawText, msg.text)) {
        slot.matched = true;
        slot.pendingId = msg.id;
        slot.displayText = msg.text.trim() || slot.rawText;
        matchedLocalIds.add(msg.id);
        break;
      }
    }
  }

  const nonFailedRows: QueueStripRow[] = slots.map((slot, idx) => ({
    key: slot.pendingId ? `local:${slot.pendingId}` : `server:${idx}:${slot.rawText}`,
    text: slot.displayText,
    status: "queued",
    ...(slot.pendingId ? { pendingId: slot.pendingId } : {}),
  }));

  const failedRows: QueueStripRow[] = [];

  for (const msg of localQueued) {
    if (matchedLocalIds.has(msg.id)) continue;
    const text = msg.text.trim() || msg.text;
    if (msg.state === "sending") {
      nonFailedRows.push({
        key: `local:${msg.id}`,
        text,
        status: "sending",
        pendingId: msg.id,
      });
    } else if (msg.state === "queued") {
      nonFailedRows.push({
        key: `local:${msg.id}`,
        text,
        status: "queued",
        pendingId: msg.id,
      });
    } else if (draftConflictPendingId && msg.id === draftConflictPendingId) {
      failedRows.push({
        key: `local:${msg.id}`,
        text,
        status: "conflict",
        pendingId: msg.id,
      });
    } else {
      failedRows.push({
        key: `local:${msg.id}`,
        text,
        status: "failed",
        pendingId: msg.id,
        error: msg.error || "Failed to send",
      });
    }
  }

  const nonFailedCount = nonFailedRows.length;
  const unknownCount = Math.max(0, cleanServerCount - nonFailedCount);
  const totalQueuedCount = nonFailedCount + unknownCount;
  const hasAnyRows = nonFailedRows.length > 0 || failedRows.length > 0;
  const visible = hasAnyRows || unknownCount > 0;
  const compact = !hasAnyRows && unknownCount > 0;

  const queuedRows = nonFailedRows.slice(0, MAX_VISIBLE_QUEUED_ROWS);
  const overflowQueuedCount = Math.max(0, nonFailedRows.length - MAX_VISIBLE_QUEUED_ROWS);
  const hiddenQueuedCount = compact ? 0 : overflowQueuedCount + unknownCount;
  const visibleRows = [...queuedRows, ...failedRows];

  const title = compact
    ? totalQueuedCount === 1
      ? "1 message queued"
      : `${totalQueuedCount} messages queued`
    : totalQueuedCount > 1
      ? `Queued (${totalQueuedCount})`
      : "Queued";

  return {
    visible,
    compact,
    title,
    totalQueuedCount,
    unknownCount,
    queuedRows,
    failedRows,
    visibleRows,
    hiddenQueuedCount,
  };
}
