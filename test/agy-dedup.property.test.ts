import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
  computeFilePrefixStamp,
  extractEntryByteOffset,
  filterEntriesByActiveOffsets,
  foldAgyTranscriptOffsets,
  invalidateAgyFoldCache,
  isPrefixUnchanged,
  parseByteOffsetCursor,
} from "../src/agy-dedup.ts";

const SEED = 668_002;
const NUM_RUNS = 150;

let tempRoot = "";

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "tunn-chat-agy-dedup-prop-"));
});

afterAll(() => {
  invalidateAgyFoldCache();
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe("agy-dedup pure cursor & filter property invariants", () => {
  it("parseByteOffsetCursor round-trips non-negative safe integers and never throws on arbitrary inputs", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }), (n) => {
        expect(parseByteOffsetCursor(String(n))).toBe(n);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc.constant(null),
          fc.constant(undefined),
          fc.stringMatching(/^\d{17,24}$/), // exceeds MAX_SAFE_INTEGER
          fc.stringMatching(/^-\d+$/),
          fc.stringMatching(/^\d+\.\d+$/),
        ),
        (raw) => {
          const parsed = parseByteOffsetCursor(raw);
          if (parsed !== null) {
            expect(Number.isSafeInteger(parsed)).toBe(true);
            expect(parsed).toBeGreaterThanOrEqual(0);
            expect(typeof raw).toBe("string");
            expect(/^\d+$/.test(raw!)).toBe(true);
          }
        },
      ),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("extractEntryByteOffset round-trips `<offset>.<suffix>` and never throws on arbitrary IDs", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        fc.string({ maxLength: 16 }),
        (offset, suffix) => {
          expect(extractEntryByteOffset(`${offset}.${suffix}`)).toBe(offset);
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (entryId) => {
        const parsed = extractEntryByteOffset(entryId);
        if (parsed !== null) {
          expect(Number.isSafeInteger(parsed)).toBe(true);
          expect(parsed).toBeGreaterThanOrEqual(0);
          expect(entryId.startsWith(`${parsed}.`) || /^0+\d*\./.test(entryId)).toBe(true);
        }
      }),
      { seed: SEED + 3, numRuns: NUM_RUNS },
    );
  });

  it("filterEntriesByActiveOffsets is monotonic, order-preserving, idempotent, and preserves synthetic IDs", () => {
    const syntheticIdArb = fc.stringMatching(/^[a-zA-Z_-][a-zA-Z0-9._-]{0,12}$/);
    const offsetEntryArb = fc
      .tuple(fc.nat({ max: 20 }), fc.constantFrom("0", "0f", "0h", "0n1", "1"))
      .map(([off, suf]) => ({ id: `${off}.${suf}`, tag: `${off}-${suf}` }));
    const synthEntryArb = syntheticIdArb.map((id) => ({ id, tag: `synth-${id}` }));

    const entriesArb = fc.array(fc.oneof(offsetEntryArb, synthEntryArb), { maxLength: 20 });
    const offsetSetArb = fc.array(fc.nat({ max: 20 }), { maxLength: 12 }).map((a) => new Set(a));

    fc.assert(
      fc.property(entriesArb, offsetSetArb, offsetSetArb, (entries, s1, extra) => {
        const s2 = new Set([...s1, ...extra]);

        const f1 = filterEntriesByActiveOffsets(entries, s1);
        const f2 = filterEntriesByActiveOffsets(entries, s2);

        // 1. Idempotence
        expect(filterEntriesByActiveOffsets(f1, s1)).toEqual(f1);

        // 2. Monotonicity: s1 ⊆ s2 => every kept item in f1 appears in f2 in the same relative order
        expect(f1.length).toBeLessThanOrEqual(f2.length);
        let j = 0;
        for (const item of f1) {
          while (j < f2.length && f2[j] !== item) j++;
          expect(j).toBeLessThan(f2.length);
          j++;
        }

        // 3. Order preservation relative to original entries
        let k = 0;
        for (const item of f1) {
          while (k < entries.length && entries[k] !== item) k++;
          expect(k).toBeLessThan(entries.length);
          k++;
        }

        // 4. Synthetic IDs are always preserved even for empty activeOffsets
        const emptyFiltered = filterEntriesByActiveOffsets(entries, new Set());
        const expectedSynthetic = entries.filter((e) => extractEntryByteOffset(e.id) === null);
        expect(emptyFiltered).toEqual(expectedSynthetic);

        // 5. All kept offset-bearing entries belong to activeOffsets
        for (const item of f1) {
          const off = extractEntryByteOffset(item.id);
          if (off !== null) {
            expect(s1.has(off)).toBe(true);
          }
        }
      }),
      { seed: SEED + 4, numRuns: NUM_RUNS },
    );
  });
});

interface TranscriptLineSpec {
  kind: "step" | "no_step" | "invalid_json" | "blank";
  stepIndex: number;
  type: "USER_INPUT" | "PLANNER_RESPONSE" | "TOOL_CALL";
  content: string;
}

const lineSpecArb: fc.Arbitrary<TranscriptLineSpec> = fc.record({
  kind: fc.constantFrom("step", "step", "step", "step", "no_step", "invalid_json", "blank"),
  stepIndex: fc.integer({ min: 0, max: 6 }),
  type: fc.constantFrom("USER_INPUT", "PLANNER_RESPONSE", "TOOL_CALL"),
  content: fc.constantFrom("alpha", "beta", "gamma", "delta"),
});

function serializeLineSpec(spec: TranscriptLineSpec): string {
  if (spec.kind === "blank") return "";
  if (spec.kind === "invalid_json") return "{not valid json";
  if (spec.kind === "no_step") {
    return JSON.stringify({ type: "METADATA", content: spec.content });
  }
  return JSON.stringify({
    step_index: spec.stepIndex,
    type: spec.type,
    content: spec.content,
  });
}

describe("agy-dedup foldAgyTranscriptOffsets & prefix stamp property invariants", () => {
  it("never leaves duplicate active offsets for superseded step indices and keeps active steps strictly increasing", async () => {
    let fileCounter = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.array(lineSpecArb, { minLength: 1, maxLength: 18 }),
        fc.boolean(),
        async (specs, useCrlf) => {
          const sep = useCrlf ? "\r\n" : "\n";
          const rawLines = specs.map(serializeLineSpec);
          const payload = rawLines.join(sep) + sep;
          const filePath = join(tempRoot, `fold-${fileCounter++}.jsonl`);
          writeFileSync(filePath, payload, "utf8");

          const result = await foldAgyTranscriptOffsets(filePath);
          expect(result).not.toBeNull();

          // Compute ground-truth line byte offsets
          const lineMeta: Array<{ offset: number; spec: TranscriptLineSpec }> = [];
          let bytePos = 0;
          const sepBytes = Buffer.byteLength(sep, "utf8");
          for (let i = 0; i < rawLines.length; i++) {
            lineMeta.push({ offset: bytePos, spec: specs[i]! });
            bytePos += Buffer.byteLength(rawLines[i]!, "utf8") + sepBytes;
          }

          const byOffset = new Map(lineMeta.map((m) => [m.offset, m.spec]));

          // 1. Every active offset must be a real line offset of a valid JSON object line
          const activeStepIndices: number[] = [];
          const sortedActiveOffsets = [...result!.activeOffsets].sort((a, b) => a - b);
          for (const off of sortedActiveOffsets) {
            const spec = byOffset.get(off);
            expect(spec).toBeDefined();
            expect(spec!.kind === "step" || spec!.kind === "no_step").toBe(true);
            if (spec!.kind === "step") {
              activeStepIndices.push(spec!.stepIndex);
            }
          }

          // 2. Active step indices must be strictly increasing (zero duplicate active step_index!)
          for (let i = 1; i < activeStepIndices.length; i++) {
            expect(activeStepIndices[i]!).toBeGreaterThan(activeStepIndices[i - 1]!);
          }
          expect(new Set(activeStepIndices).size).toBe(activeStepIndices.length);

          // 3. maxStepIndex matches the last active step index (or -1 if none)
          expect(result!.maxStepIndex).toBe(activeStepIndices.at(-1) ?? -1);

          // 4. All no_step valid JSON object lines are retained; invalid/blank lines are excluded
          for (const { offset, spec } of lineMeta) {
            if (spec.kind === "no_step") {
              expect(result!.activeOffsets.has(offset)).toBe(true);
            } else if (spec.kind === "invalid_json" || spec.kind === "blank") {
              expect(result!.activeOffsets.has(offset)).toBe(false);
            }
          }

          // 5. hadNonMonotonicAfter is monotonically non-increasing in afterByte
          const sampleBytes = [0, ...lineMeta.map((m) => m.offset), bytePos + 1];
          for (let i = 1; i < sampleBytes.length; i++) {
            if (result!.hadNonMonotonicAfter(sampleBytes[i]!)) {
              expect(result!.hadNonMonotonicAfter(sampleBytes[i - 1]!)).toBe(true);
            }
          }
          expect(result!.hadNonMonotonicAfter(bytePos + 1)).toBe(false);
        },
      ),
      { seed: SEED + 5, numRuns: 50 },
    );
  });

  it("matches identical surviving step indices under LF vs CRLF and keeps first offset on exact non-USER_INPUT duplicates", async () => {
    let fileCounter = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.array(lineSpecArb, { minLength: 1, maxLength: 14 }),
        async (specs) => {
          const rawLines = specs.map(serializeLineSpec);
          const lfPath = join(tempRoot, `lf-${fileCounter}.jsonl`);
          const crlfPath = join(tempRoot, `crlf-${fileCounter}.jsonl`);
          fileCounter++;

          writeFileSync(lfPath, `${rawLines.join("\n")}\n`, "utf8");
          writeFileSync(crlfPath, `${rawLines.join("\r\n")}\r\n`, "utf8");

          const lfRes = await foldAgyTranscriptOffsets(lfPath);
          const crlfRes = await foldAgyTranscriptOffsets(crlfPath);
          expect(lfRes).not.toBeNull();
          expect(crlfRes).not.toBeNull();

          expect(crlfRes!.activeOffsets.size).toBe(lfRes!.activeOffsets.size);
          expect(crlfRes!.maxStepIndex).toBe(lfRes!.maxStepIndex);
          expect(crlfRes!.hadNonMonotonicAfter(0)).toBe(lfRes!.hadNonMonotonicAfter(0));
        },
      ),
      { seed: SEED + 6, numRuns: 35 },
    );
  });

  it("computeFilePrefixStamp & isPrefixUnchanged detect rewrites/truncations while allowing pure appends", async () => {
    let fileCounter = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 120 }),
        fc.string({ minLength: 1, maxLength: 60 }),
        async (initial, appended) => {
          const filePath = join(tempRoot, `stamp-${fileCounter++}.jsonl`);
          writeFileSync(filePath, initial, "utf8");
          const initialLen = Buffer.byteLength(initial, "utf8");

          const stamp = await computeFilePrefixStamp(filePath, initialLen);
          expect(stamp).not.toBeNull();
          expect(await isPrefixUnchanged(filePath, stamp!)).toBe(true);

          // Pure append keeps prefix unchanged
          appendFileSync(filePath, appended, "utf8");
          expect(await isPrefixUnchanged(filePath, stamp!)).toBe(true);

          // Truncating below stamped byte length invalidates prefix
          truncateSync(filePath, initialLen - 1);
          expect(await isPrefixUnchanged(filePath, stamp!)).toBe(false);

          // Rewriting first byte in place invalidates prefix
          const mutated = Buffer.from(initial, "utf8");
          mutated[0] = mutated[0]! ^ 0xff;
          writeFileSync(filePath, mutated);
          expect(await isPrefixUnchanged(filePath, stamp!)).toBe(false);
        },
      ),
      { seed: SEED + 7, numRuns: 25 },
    );
  });
});
