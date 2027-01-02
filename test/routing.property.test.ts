import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import { PALETTE_KEYS } from "../web/src/palette.ts";
import {
  buildHashPaneRoute,
  buildHashRootRoute,
  isHashRoute,
  parseRouteFromLocation,
} from "../web/src/routing.ts";

const SEED = 668_006;
const NUM_RUNS = 150;

const hex6Arb = fc.stringMatching(/^[0-9a-fA-F]{6}$/);
const paneIdArb = fc.oneof(
  fc.string({ minLength: 1, maxLength: 32 }),
  fc.stringMatching(/^[a-zA-Z0-9 _/?#%&=+.:@~-]{1,28}$/),
  fc.constantFrom("pane/1", "pane?a=1&b=2", "pane#frag", "100% done", "%2F%20", "中文/🚀"),
);

const querySpecArb = fc.record({
  embed: fc.constantFrom(undefined, "1", "true", "0", "false"),
  theme: fc.constantFrom(undefined, "dark", "light", "invalid"),
  tabs: fc.option(fc.integer({ min: 0, max: 999 }), { nil: undefined }),
  bg: fc.option(hex6Arb, { nil: undefined }),
  panel: fc.option(hex6Arb, { nil: undefined }),
  raised: fc.option(hex6Arb, { nil: undefined }),
  line: fc.option(hex6Arb, { nil: undefined }),
  fg: fc.option(hex6Arb, { nil: undefined }),
  dim: fc.option(hex6Arb, { nil: undefined }),
});

function buildQueryString(spec: {
  embed?: string;
  theme?: string;
  tabs?: number;
  bg?: string;
  panel?: string;
  raised?: string;
  line?: string;
  fg?: string;
  dim?: string;
}): string {
  const params = new URLSearchParams();
  if (spec.embed !== undefined) params.set("embed", spec.embed);
  if (spec.theme !== undefined) params.set("theme", spec.theme);
  if (spec.tabs !== undefined) params.set("tabs", String(spec.tabs));
  for (const key of PALETTE_KEYS) {
    const val = spec[key];
    if (val !== undefined) params.set(key, val);
  }
  return params.toString();
}

describe("routing property invariants", () => {
  it("round-trips arbitrary pane IDs (including special/encoded/unicode chars) and preserves hash query & palette params", () => {
    fc.assert(
      fc.property(paneIdArb, querySpecArb, (paneId, querySpec) => {
        const query = buildQueryString(querySpec);
        const initialHash = query ? `#/?${query}` : "#/";

        const paneHash = buildHashPaneRoute(paneId, initialHash);
        expect(isHashRoute(paneHash)).toBe(true);

        const parsed = parseRouteFromLocation({
          pathname: "/",
          search: "",
          hash: paneHash,
        });

        // Exact pane ID round-trip
        expect(parsed.paneId).toBe(paneId);

        // Query & palette params preserved identically
        const expectedEmbed = querySpec.embed === "1" || querySpec.embed === "true";
        const expectedTheme =
          querySpec.theme === "dark" || querySpec.theme === "light" ? querySpec.theme : null;
        const expectedTabs = querySpec.tabs ?? null;

        expect(parsed.embed).toBe(expectedEmbed);
        expect(parsed.themeParam).toBe(expectedTheme);
        expect(parsed.tabCount).toBe(expectedTabs);

        for (const key of PALETTE_KEYS) {
          const rawHex = querySpec[key];
          expect(parsed.palette[key]).toBe(rawHex ? `#${rawHex.toLowerCase()}` : undefined);
        }

        // Switching to root route clears paneId while preserving all query & palette params
        const rootHash = buildHashRootRoute(paneHash);
        expect(isHashRoute(rootHash)).toBe(true);
        const parsedRoot = parseRouteFromLocation({
          pathname: "/",
          search: "",
          hash: rootHash,
        });
        expect(parsedRoot.paneId).toBeNull();
        expect(parsedRoot.embed).toBe(parsed.embed);
        expect(parsedRoot.themeParam).toBe(parsed.themeParam);
        expect(parsedRoot.tabCount).toBe(parsed.tabCount);
        expect(parsedRoot.palette).toEqual(parsed.palette);
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
  });

  it("never throws on arbitrary or malformed percent-escape URLs and always returns normalized fields", () => {
    const malformedArb = fc.oneof(
      fc.string({ maxLength: 60 }),
      fc.constantFrom(
        "#/pane/%",
        "#/pane/%2",
        "#/pane/%ZZ",
        "#/pane/%E0%A4%A",
        "#/pane/%E0%A4%A?theme=dark&tabs=99999999999999999999999&bg=zzzzzz",
        "/pane/%E0%A4%A",
        "/pane/%",
      ),
    );

    fc.assert(
      fc.property(malformedArb, malformedArb, malformedArb, (pathname, search, hash) => {
        const parsed = parseRouteFromLocation({ pathname, search, hash });

        expect(typeof parsed.embed).toBe("boolean");
        expect(
          parsed.themeParam === null ||
            parsed.themeParam === "dark" ||
            parsed.themeParam === "light",
        ).toBe(true);
        if (parsed.tabCount !== null) {
          expect(Number.isSafeInteger(parsed.tabCount)).toBe(true);
          expect(parsed.tabCount).toBeGreaterThanOrEqual(0);
        }
        for (const key of PALETTE_KEYS) {
          const val = parsed.palette[key];
          if (val !== undefined) {
            expect(/^#[0-9a-f]{6}$/.test(val)).toBe(true);
          }
        }
      }),
      { seed: SEED + 1, numRuns: NUM_RUNS },
    );
  });

  it("lets valid hash query params override search query params while falling back cleanly", () => {
    fc.assert(
      fc.property(
        paneIdArb,
        paneIdArb,
        fc.constantFrom("dark" as const, "light" as const),
        fc.constantFrom("dark" as const, "light" as const),
        hex6Arb,
        hex6Arb,
        (pathPane, hashPane, searchTheme, hashTheme, searchBg, hashBg) => {
          const hash = buildHashPaneRoute(hashPane, `#/?theme=${hashTheme}&bg=${hashBg}&embed=0`);
          const parsed = parseRouteFromLocation({
            pathname: `/pane/${encodeURIComponent(pathPane)}`,
            search: `?embed=1&theme=${searchTheme}&bg=${searchBg}&panel=${searchBg}`,
            hash,
          });

          expect(parsed.paneId).toBe(hashPane);
          expect(parsed.themeParam).toBe(hashTheme);
          expect(parsed.embed).toBe(false);
          expect(parsed.palette.bg).toBe(`#${hashBg.toLowerCase()}`);
          expect(parsed.palette.panel).toBe(`#${searchBg.toLowerCase()}`);
        },
      ),
      { seed: SEED + 2, numRuns: NUM_RUNS },
    );
  });
});
