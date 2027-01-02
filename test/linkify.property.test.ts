import { describe, expect, it } from "bun:test";
import * as fc from "fast-check";
import {
  addressesIn,
  hasExplicitFileUriPath,
  parseFileUriForCopy,
  parseLocalPathForCopy,
  resolveMarkdownHref,
  toFileUri,
  tokenizeLinkedText,
} from "../web/src/linkify.ts";
import { addressIn } from "../web/src/ovis/address.ts";
import { isPath, pathsIn } from "../web/src/ovis/paths.ts";

const SEED = 669_100;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

const linkSoupTokenArb = fc.constantFrom(
  "https://example.com/a",
  "http://localhost:7318/pane/p1",
  "http://meng-rig.tunn:8765/tasks/T-669",
  "localhost:3000/api",
  "127.0.0.1:8765/health",
  "www.example.org/docs",
  "mailto:dev@example.com",
  "file:///home/dev/app.ts#L10-L20",
  "@/home/dev/.cache/tunn.sh/uploads/2027-01-02/shot.png",
  "~/notes.md:12:4",
  "./src/foo.ts",
  "../bar.ts:9",
  "web/src/App.tsx:42",
  "docs/guide.md#L10-L20",
  "C:\\Users\\dev\\app.ts:10",
  "@base-ui/react",
  "/help",
  "y/n",
  "CI/CD",
  "2027/01/02",
  "//server/share/a.txt",
  "/",
  "@",
  "~/",
  "./",
  "../",
  "#L10-L20",
  ":42:5",
  "javascript:alert(1)",
  "data:text/html,hi",
  "(", ")", "[", "]", "{", "}", "<", ">", ".", ",", ":", ";", "!", "?", "...", "…",
  " ", "\n", "\\n", "\t", "测试", "에서", "。", "（", "）", "「", "」", "😀", "\u0007",
  "$HOST", "{id}", "%s", "%20", "compare/abc...def",
);

const linkSoupArb = fc
  .array(linkSoupTokenArb, { minLength: 0, maxLength: 18 })
  .map((parts) => parts.join(""));

describe("linkify fast-check property invariants", () => {
  it("round-trip text preservation: tokenizeLinkedText ALWAYS reproduces exact input with contiguous non-overlapping spans", () => {
    const inputArb = fc.oneof(
      fc.string({ maxLength: 160 }),
      fc.string({ unit: "binary", maxLength: 120 }),
      linkSoupArb,
    );

    fc.assert(
      fc.property(inputArb, fc.boolean(), (text, cut) => {
        const segments = tokenizeLinkedText(text, cut);
        expect(segments.map((s) => s.raw).join("")).toBe(text);

        let cursor = 0;
        for (const seg of segments) {
          expect(seg.start).toBe(cursor);
          expect(seg.end).toBeGreaterThan(seg.start);
          expect(seg.end).toBeLessThanOrEqual(text.length);
          expect(text.slice(seg.start, seg.end)).toBe(seg.raw);
          if (seg.kind !== "text") {
            expect(seg.raw.length).toBeLessThanOrEqual(2000);
            expect(CONTROL_CHAR_RE.test(seg.raw)).toBe(false);
            expect(CONTROL_CHAR_RE.test(seg.href)).toBe(false);
            expect(/^(?:javascript|data|vbscript):/i.test(seg.href)).toBe(false);
          }
          cursor = seg.end;
        }
        expect(cursor).toBe(text.length);
      }),
      { seed: SEED, numRuns: 400 },
    );
  });

  it("addressesIn emits strictly non-overlapping valid spans and matches tokenizeLinkedText link segments", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 120 }), linkSoupArb), fc.boolean(), (text, cut) => {
        const matches = addressesIn(text, cut);
        const segMatches = tokenizeLinkedText(text, cut).filter((s) => s.kind !== "text");
        expect(segMatches).toEqual(matches);

        let prevEnd = 0;
        for (const m of matches) {
          expect(m.start).toBeGreaterThanOrEqual(prevEnd);
          expect(m.end).toBeGreaterThan(m.start);
          expect(text.slice(m.start, m.end)).toBe(m.raw);
          if (m.kind === "file") {
            expect(m.copyPath).toBeTruthy();
            expect(resolveMarkdownHref(m.href, false)).toBeUndefined();
            const resolvedWithCwd = toFileUri(m.href, "/home/dev/repo");
            if (resolvedWithCwd !== null) {
              expect(hasExplicitFileUriPath(resolvedWithCwd)).toBe(true);
            }
            const embedHref = resolveMarkdownHref(m.href, true, "/home/dev/repo");
            if (embedHref !== undefined) {
              expect(embedHref.startsWith("/__tunn_file?uri=")).toBe(true);
              const decodedUri = decodeURIComponent(embedHref.slice("/__tunn_file?uri=".length));
              expect(hasExplicitFileUriPath(decodedUri)).toBe(true);
            }
          } else {
            expect(resolveMarkdownHref(m.href, false)).toBe(m.href);
            expect(resolveMarkdownHref(m.href, true)).toBe(m.href);
          }
          prevEnd = m.end;
        }
      }),
      { seed: SEED + 1, numRuns: 300 },
    );
  });

  it("preserves balanced brackets, CJK adjacency, and ellipsis rejection invariants on generated URLs", () => {
    const hostLabelArb = fc.string({ unit: fc.constantFrom("a", "b", "x", "1", "2"), minLength: 1, maxLength: 8 });
    const segArb = fc.string({ unit: fc.constantFrom("a", "b", "x", "1", "2", "-", "_"), minLength: 1, maxLength: 8 });
    const hostArb = fc.oneof(
      fc.tuple(hostLabelArb, fc.constantFrom(".com", ".dev", ".org", ".tunn")).map(([a, tld]) => `https://${a}${tld}`),
      fc.constantFrom("http://localhost:3000", "http://127.0.0.1:8765", "http://meng-rig.tunn:8765", "https://www.example.com"),
    );
    const pathArb = fc
      .array(fc.oneof({ weight: 3, arbitrary: segArb }, { weight: 1, arbitrary: fc.constant("foo_(bar)") }), {
        minLength: 1,
        maxLength: 3,
      })
      .map((parts) => `/${parts.join("/")}`);
    const urlArb = fc.tuple(hostArb, pathArb).map(([h, p]) => `${h}${p}`);
    const wrapArb = fc.constantFrom<[string, string]>(
      ["", ""],
      ["(", ")"],
      ["(", ")(note)"],
      ["[", "]"],
      ["[", "][1]"],
      ["（", "）"],
      ["「", "」"],
      ["打开", "测试"],
      ["docs: ", "에서 봤어요"],
      ["see ", "。next"],
    );

    fc.assert(
      fc.property(urlArb, wrapArb, (url, [prefix, suffix]) => {
        const matches = addressesIn(`${prefix}${url}${suffix}`);
        expect(matches.map((m) => m.raw)).toEqual([url]);
        expect(matches[0]!.href).toBe(url);

        // Truncated ellipsis variants must never linkify
        expect(addressesIn(`(${url}...)`)).toEqual([]);
        expect(addressesIn(`[${url}…]`)).toEqual([]);
        expect(addressesIn(`${url}...`)).toEqual([]);
      }),
      { seed: SEED + 2, numRuns: 250 },
    );
  });

  it("supports bare localhost:PORT and IPv4:PORT while rejecting invalid ports and unsafe schemes", () => {
    const portArb = fc.integer({ min: 1, max: 65535 });
    const octetArb = fc.integer({ min: 0, max: 255 });
    const pathArb = fc.constantFrom("", "/", "/api/health", "/pane/p1?theme=dark");

    fc.assert(
      fc.property(portArb, octetArb, octetArb, octetArb, octetArb, pathArb, (port, a, b, c, d, path) => {
        const local = `localhost:${port}${path}`;
        const ip = `${a}.${b}.${c}.${d}:${port}${path}`;
        const text = `Open ${local} or ${ip} now.`;
        const matches = addressesIn(text);
        expect(matches.map((m) => m.raw)).toEqual([local, ip]);
        expect(matches.map((m) => m.href)).toEqual([`http://${local}`, `http://${ip}`]);
      }),
      { seed: SEED + 3, numRuns: 150 },
    );
  });

  it("never throws on arbitrary Unicode across linkify, addressIn, and paths helpers", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 120 }), fc.string({ unit: "binary", maxLength: 120 })), (s) => {
        expect(() => addressesIn(s)).not.toThrow();
        expect(() => tokenizeLinkedText(s)).not.toThrow();
        expect(() => resolveMarkdownHref(s, false)).not.toThrow();
        expect(() => resolveMarkdownHref(s, true)).not.toThrow();
        expect(() => parseFileUriForCopy(s)).not.toThrow();
        expect(() => parseLocalPathForCopy(s)).not.toThrow();
        expect(() => addressIn(s)).not.toThrow();
        expect(() => pathsIn(s)).not.toThrow();
        expect(() => isPath(s)).not.toThrow();
      }),
      { seed: SEED + 4, numRuns: 300 },
    );
  });

  it("handles Ovis linked.test.ts command-output edge cases, cut mode, and 60k-char adversarial inputs linearly", () => {
    for (const [text, ...expected] of [
      ["https://home-server.ts.net:17421/next", "https://home-server.ts.net:17421/next"],
      ["curl -s 'https://a.kr/x?a=1&b=2' | sh", "https://a.kr/x?a=1&b=2"],
      ["fetch(https://a.kr/x_(y));", "https://a.kr/x_(y)"],
      ["[https://a.kr], (http://localhost:5173/).", "https://a.kr", "http://localhost:5173/"],
      ["docs: https://a.kr/guide에서 봅니다", "https://a.kr/guide"],
      ["  Local:   http://localhost:5173/\n  Network: http://10.0.0.2:5173/", "http://localhost:5173/", "http://10.0.0.2:5173/"],
      ["see www.a.kr/x.", "www.a.kr/x"],
      ["│ https://a.kr/x │", "https://a.kr/x"],
      ["ORIGINS=https://a.kr,https://b.kr", "https://a.kr", "https://b.kr"],
      ["[https://a.kr/x](https://a.kr/x)", "https://a.kr/x", "https://a.kr/x"],
      ["http://localhost:3000,http://localhost:5173", "http://localhost:3000", "http://localhost:5173"],
      ["get(https://a.kr/x);foo()", "https://a.kr/x"],
      ["'one\\nhttps://a.kr/x_'", "https://a.kr/x_"],
      ["https://a.kr/%ED%95%9C?u=https%3A%2F%2Fb.kr", "https://a.kr/%ED%95%9C?u=https%3A%2F%2Fb.kr"],
      ["https://web.archive.org/web/2024/https://a.kr/x", "https://web.archive.org/web/2024/https://a.kr/x"],
      ["a\\nwww.a.kr/x, www.b.kr", "www.a.kr/x", "www.b.kr"],
      ["https://a.kr/$OWNER/x"],
      ["https://a.kr/$(id)"],
      ["https://a.kr/%s/x"],
      ["https://a.kr/users/<id>/posts"],
      ["https://a.kr/pull/12…"],
      ["https://a.kr/pull/12..."],
      ["`https://${host}/x`"],
      ["https://a.kr/${id}"],
      ["https://<host>:80/"],
      ["git@www.a.kr:x"],
      ["https://"],
      ["a//b www. x"],
      ["xhttps://a.kr"],
      ["/www.a.kr"],
    ] as const) {
      expect(addressesIn(text).map((m) => m.raw)).toEqual([...expected]);
    }

    expect([addressesIn("see https://a.kr/pull/12", true), addressesIn("https://a.kr/x and", true).length]).toEqual([[], 1]);

    const began = performance.now();
    for (const odd of [")", "),", ".", "(", "([", "https://", "a.", "https://a.kr/x"]) {
      addressesIn(`https://a.kr/${odd.repeat(60_000)}x`);
    }
    expect(performance.now() - began).toBeLessThan(2_000);

    // Linear-time regression guard for colon-delimited runs (no O(N^2) prefix rescan)
    const colonBegan = performance.now();
    expect(addressesIn(`${"a:".repeat(30_000)}/`)).toEqual([]);
    expect(addressesIn(":/".repeat(30_000))).toEqual([]);
    const pathListMatches = addressesIn("/usr/local/bin:".repeat(5_000));
    expect(pathListMatches).toHaveLength(5_000);
    expect(performance.now() - colonBegan).toBeLessThan(200);
  });

  it("every emitted embed /__tunn_file?uri=... decodes to a valid file:// URI with explicit authority + path across arbitrary path soup and cwd values", () => {
    const cwdArb = fc.constantFrom<string | null>(
      null,
      "",
      "/home/dev/repo",
      "/",
      "~/work/project",
      "~",
      "C:\\Users\\dev\\repo",
      "/C:/Users/dev/repo",
    );

    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 160 }), linkSoupArb), cwdArb, fc.boolean(), (text, cwd, cut) => {
        const segments = tokenizeLinkedText(text, cut, cwd);
        expect(segments.map((s) => s.raw).join("")).toBe(text);

        for (const seg of segments) {
          if (seg.kind !== "file") continue;
          const fileUri = toFileUri(seg.href, cwd);
          if (fileUri !== null) {
            expect(hasExplicitFileUriPath(fileUri)).toBe(true);
            const encoded = `/__tunn_file?uri=${encodeURIComponent(fileUri)}`;
            const decoded = decodeURIComponent(encoded.slice("/__tunn_file?uri=".length));
            expect(decoded).toBe(fileUri);
            expect(hasExplicitFileUriPath(decoded)).toBe(true);
          }
        }
      }),
      { seed: SEED + 10, numRuns: 350 },
    );
  });
});
