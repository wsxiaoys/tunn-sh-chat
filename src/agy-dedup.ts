import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";

const CHUNK_BYTES = 64 * 1024;
const MAX_FOLD_CACHE_ENTRIES = 128;
const BYTE_OFFSET_CURSOR_RE = /^\d+$/;
const ENTRY_OFFSET_RE = /^(\d+)\./;

export interface FilePrefixStamp {
  dev: bigint;
  ino: bigint;
  afterByte: number;
  prefixHash: string;
}

export interface AgyFoldResult {
  activeOffsets: Set<number>;
  maxStepIndex: number;
  hadNonMonotonicAfter(afterByte: number): boolean;
}

interface FoldCacheEntry {
  key: string;
  result: AgyFoldResult;
}

const foldCache = new Map<string, FoldCacheEntry>();

/**
 * Parses a numeric byte-offset cursor (as emitted by `jsonl.ts` records).
 * Returns `null` for composite or non-numeric cursors.
 */
export function parseByteOffsetCursor(cursor: string | null | undefined): number | null {
  if (typeof cursor !== "string" || !BYTE_OFFSET_CURSOR_RE.test(cursor)) {
    return null;
  }
  const value = Number(cursor);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Extracts the leading byte offset from a `jsonl.ts` entry id
 * (e.g. `128.0`, `128.0f`, `128.0h`, `128.0n1` -> `128`).
 * Returns `null` for synthetic IDs that do not start with a byte offset.
 */
export function extractEntryByteOffset(entryId: string): number | null {
  const match = ENTRY_OFFSET_RE.exec(entryId);
  if (!match) return null;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : null;
}

/**
 * Records the inode identity and SHA-256 hash of bytes `[0, afterByte)` in `filePath`
 * using bounded chunk reads so large files never allocate unbounded buffers.
 * Returns `null` if `filePath` is not a readable regular file or is shorter than `afterByte`.
 */
export async function computeFilePrefixStamp(
  filePath: string,
  afterByte: number,
): Promise<FilePrefixStamp | null> {
  if (!Number.isSafeInteger(afterByte) || afterByte < 0) return null;

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }

  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return null;
    const fileSize = Number(st.size);
    if (!Number.isSafeInteger(fileSize) || fileSize < afterByte) return null;

    const hash = createHash("sha256");
    if (afterByte > 0) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, afterByte));
      let pos = 0;
      while (pos < afterByte) {
        const toRead = Math.min(buf.length, afterByte - pos);
        const { bytesRead } = await handle.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) return null;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    }

    return {
      dev: st.dev,
      ino: st.ino,
      afterByte,
      prefixHash: hash.digest("hex"),
    };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Verifies that `filePath` still refers to the same `(dev, ino)` regular file,
 * has size >= `prevStamp.afterByte`, and has identical bytes in `[0, prevStamp.afterByte)`.
 * Returns `false` if the file was replaced, shrunk, or rewritten in place.
 */
export async function isPrefixUnchanged(
  filePath: string,
  prevStamp: FilePrefixStamp,
): Promise<boolean> {
  if (!Number.isSafeInteger(prevStamp.afterByte) || prevStamp.afterByte < 0) {
    return false;
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return false;
  }

  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return false;
    if (st.dev !== prevStamp.dev || st.ino !== prevStamp.ino) return false;
    const fileSize = Number(st.size);
    if (!Number.isSafeInteger(fileSize) || fileSize < prevStamp.afterByte) return false;

    const hash = createHash("sha256");
    if (prevStamp.afterByte > 0) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, prevStamp.afterByte));
      let pos = 0;
      while (pos < prevStamp.afterByte) {
        const toRead = Math.min(buf.length, prevStamp.afterByte - pos);
        const { bytesRead } = await handle.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) return false;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    }

    return hash.digest("hex") === prevStamp.prefixHash;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Clears cached fold state for a specific transcript file or all files.
 */
export function invalidateAgyFoldCache(filePath?: string): void {
  if (filePath === undefined) {
    foldCache.clear();
  } else {
    foldCache.delete(filePath);
  }
}

/**
 * Scans an `agy` `transcript_full.jsonl` file in physical byte order and folds
 * steps by `step_index` using Ovis `foldStep` semantics:
 * - When `step_index <= active.at(-1).stepIndex`:
 *   - If the line is a `USER_INPUT` that causes `jsonl.ts` `standing()` to rewind
 *     (`step_index === 0` or `step_index - 1` is active), pop all active steps
 *     `>= step_index` and keep the newer offset so both parsers agree.
 *   - Otherwise, if an active step with the same `step_index` has a byte-identical
 *     digest, ignore the duplicate line (keeping the first occurrence).
 *   - Otherwise pop all active steps with `step_index >= current` and push the
 *     replacement line.
 *
 * Results are cached in a bounded LRU keyed by `dev:ino:size:mtimeNs:ctimeNs`.
 * Returns `null` if `filePath` is not a readable regular file.
 */
export async function foldAgyTranscriptOffsets(filePath: string): Promise<AgyFoldResult | null> {
  try {
    const quickStat = await stat(filePath, { bigint: true });
    if (!quickStat.isFile()) return null;
    const quickKey = `${quickStat.dev}:${quickStat.ino}:${quickStat.size}:${quickStat.mtimeNs}:${quickStat.ctimeNs}`;
    const cached = foldCache.get(filePath);
    if (cached && cached.key === quickKey) {
      foldCache.delete(filePath);
      foldCache.set(filePath, cached);
      return cached.result;
    }
  } catch {
    return null;
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }

  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return null;
    const cacheKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    const cached = foldCache.get(filePath);
    if (cached && cached.key === cacheKey) {
      foldCache.delete(filePath);
      foldCache.set(filePath, cached);
      return cached.result;
    }

    const active: Array<{ stepIndex: number; offset: number; digest: bigint }> = [];
    const extraOffsets: number[] = [];
    const nonMonotonicOffsets: number[] = [];

    const processLine = (lineBytes: Buffer, lineOffset: number) => {
      if (lineBytes.length === 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(lineBytes.toString("utf8"));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

      const rawStep = (parsed as Record<string, unknown>)["step_index"];
      if (typeof rawStep !== "number" || !Number.isFinite(rawStep)) {
        extraOffsets.push(lineOffset);
        return;
      }

      const digestBytes =
        lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d
          ? lineBytes.subarray(0, lineBytes.length - 1)
          : lineBytes;
      const digest = BigInt(Bun.hash.xxHash3(digestBytes));

      const isUserInput = (parsed as Record<string, unknown>)["type"] === "USER_INPUT";
      const last = active.at(-1);
      if (last && rawStep <= last.stepIndex) {
        nonMonotonicOffsets.push(lineOffset);
        const existing = active.find((step) => step.stepIndex === rawStep);
        const standingRewinds =
          isUserInput && (rawStep === 0 || active.some((step) => step.stepIndex === rawStep - 1));
        if (!standingRewinds && existing && existing.digest === digest) {
          return;
        }
        while (active.length > 0 && active.at(-1)!.stepIndex >= rawStep) {
          active.pop();
        }
      }
      active.push({ stepIndex: rawStep, offset: lineOffset, digest });
    };

    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const carryChunks: Buffer[] = [];
    let carryLen = 0;
    let lineStartOffset = 0;
    let filePos = 0;

    while (true) {
      const { bytesRead } = await handle.read(buf, 0, CHUNK_BYTES, filePos);
      if (bytesRead <= 0) break;

      const chunk = buf.subarray(0, bytesRead);
      let cursor = 0;

      while (cursor < bytesRead) {
        const nlIdx = chunk.indexOf(0x0a, cursor);
        if (nlIdx < 0) {
          const tail = Buffer.from(chunk.subarray(cursor, bytesRead));
          carryChunks.push(tail);
          carryLen += tail.length;
          break;
        }

        const slice = chunk.subarray(cursor, nlIdx);
        let lineBytes: Buffer;
        if (carryLen > 0) {
          carryChunks.push(slice);
          lineBytes = Buffer.concat(carryChunks, carryLen + slice.length);
          carryChunks.length = 0;
          carryLen = 0;
        } else {
          lineBytes = slice;
        }

        processLine(lineBytes, lineStartOffset);
        cursor = nlIdx + 1;
        lineStartOffset = filePos + cursor;
      }

      filePos += bytesRead;
    }

    if (carryLen > 0) {
      const finalLine =
        carryChunks.length === 1 ? carryChunks[0]! : Buffer.concat(carryChunks, carryLen);
      carryChunks.length = 0;
      carryLen = 0;
      processLine(finalLine, lineStartOffset);
    }

    const activeOffsets = new Set<number>(extraOffsets);
    for (const step of active) {
      activeOffsets.add(step.offset);
    }
    const maxStepIndex = active.at(-1)?.stepIndex ?? -1;

    const result: AgyFoldResult = {
      activeOffsets,
      maxStepIndex,
      hadNonMonotonicAfter(afterByte: number): boolean {
        for (const offset of nonMonotonicOffsets) {
          if (offset >= afterByte) return true;
        }
        return false;
      },
    };

    foldCache.delete(filePath);
    foldCache.set(filePath, { key: cacheKey, result });
    while (foldCache.size > MAX_FOLD_CACHE_ENTRIES) {
      const oldest = foldCache.keys().next();
      if (oldest.done) break;
      foldCache.delete(oldest.value);
    }

    return result;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Filters `jsonl.ts` chat entries to only those whose leading byte offset is in `activeOffsets`.
 * Synthetic entry IDs that do not start with a numeric byte offset are preserved.
 */
export function filterEntriesByActiveOffsets<T extends { id: string }>(
  entries: readonly T[],
  activeOffsets: ReadonlySet<number>,
): T[] {
  return entries.filter((entry) => {
    const offset = extractEntryByteOffset(entry.id);
    if (offset === null) return true;
    return activeOffsets.has(offset);
  });
}
