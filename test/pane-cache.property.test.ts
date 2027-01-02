import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { BoundedLruCache } from "../web/src/pane-cache.ts";

const SEED = 668_005;
const NUM_RUNS = 200;

type CacheOp =
  | { kind: "set"; key: string; value: number }
  | { kind: "get"; key: string }
  | { kind: "peek"; key: string }
  | { kind: "has"; key: string }
  | { kind: "delete"; key: string }
  | { kind: "clear" };

const keyArb = fc.constantFrom("k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7");

const cacheOpArb: fc.Arbitrary<CacheOp> = fc.oneof(
  fc.record({ kind: fc.constant("set" as const), key: keyArb, value: fc.integer({ min: -100, max: 100 }) }),
  fc.record({ kind: fc.constant("get" as const), key: keyArb }),
  fc.record({ kind: fc.constant("peek" as const), key: keyArb }),
  fc.record({ kind: fc.constant("has" as const), key: keyArb }),
  fc.record({ kind: fc.constant("delete" as const), key: keyArb }),
  fc.record({ kind: fc.constant("clear" as const) }),
);

describe("BoundedLruCache model-based property invariants", () => {
  it("matches exact LRU reference model on every operation: bounded size, non-mutating peek/has, recency promotion on get/set", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -2, max: 8 }),
        fc.array(cacheOpArb, { minLength: 1, maxLength: 60 }),
        (rawCapacity, ops) => {
          const cache = new BoundedLruCache<string, number>(rawCapacity);
          const expectedMax = Math.max(1, Math.floor(rawCapacity));
          expect(cache.maxSize).toBe(expectedMax);

          // Reference model: entries ordered from LRU (index 0) to MRU (last)
          const model: Array<[string, number]> = [];

          for (const op of ops) {
            switch (op.kind) {
              case "set": {
                cache.set(op.key, op.value);
                const idx = model.findIndex(([k]) => k === op.key);
                if (idx >= 0) model.splice(idx, 1);
                model.push([op.key, op.value]);
                while (model.length > expectedMax) {
                  model.shift();
                }
                break;
              }
              case "get": {
                const actual = cache.get(op.key);
                const idx = model.findIndex(([k]) => k === op.key);
                if (idx < 0) {
                  expect(actual).toBeUndefined();
                } else {
                  const [entry] = model.splice(idx, 1);
                  model.push(entry!);
                  expect(actual).toBe(entry![1]);
                }
                break;
              }
              case "peek": {
                const keysBefore = [...cache.keys()];
                const actual = cache.peek(op.key);
                const found = model.find(([k]) => k === op.key);
                expect(actual).toBe(found ? found[1] : undefined);
                // peek MUST NOT alter eviction order
                expect([...cache.keys()]).toEqual(keysBefore);
                break;
              }
              case "has": {
                const keysBefore = [...cache.keys()];
                const actual = cache.has(op.key);
                const found = model.some(([k]) => k === op.key);
                expect(actual).toBe(found);
                // has MUST NOT alter eviction order
                expect([...cache.keys()]).toEqual(keysBefore);
                break;
              }
              case "delete": {
                const actual = cache.delete(op.key);
                const idx = model.findIndex(([k]) => k === op.key);
                if (idx < 0) {
                  expect(actual).toBe(false);
                } else {
                  model.splice(idx, 1);
                  expect(actual).toBe(true);
                }
                break;
              }
              case "clear": {
                cache.clear();
                model.length = 0;
                break;
              }
            }

            // Invariants checked after every single operation
            expect(cache.size).toBeLessThanOrEqual(cache.maxSize);
            expect(cache.size).toBe(model.length);
            expect([...cache.keys()]).toEqual(model.map(([k]) => k));
          }
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });
});
