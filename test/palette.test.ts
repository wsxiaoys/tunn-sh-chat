import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyPaletteOverrides,
  buildPaletteCssVars,
  MANAGED_PALETTE_CSS_VARS,
  palettesEqual,
  parseHexColorParam,
  parsePaletteParams,
  type StyleDeclarationLike,
} from "../web/src/palette.ts";
import { parseRouteFromLocation } from "../web/src/routing.ts";

function createFakeStyle(initial: Record<string, string> = {}) {
  const props = new Map<string, string>(Object.entries(initial));
  const setCalls: Array<[string, string]> = [];
  const removeCalls: string[] = [];
  const style: StyleDeclarationLike = {
    setProperty(property: string, value: string) {
      setCalls.push([property, value]);
      props.set(property, value);
    },
    removeProperty(property: string) {
      removeCalls.push(property);
      const prev = props.get(property) ?? "";
      props.delete(property);
      return prev;
    },
  };
  return { style, props, setCalls, removeCalls };
}

describe("parseHexColorParam", () => {
  it("accepts exact 6-hex strings and normalizes to lowercase #rrggbb", () => {
    expect(parseHexColorParam("1e1e2e")).toBe("#1e1e2e");
    expect(parseHexColorParam("CDD6F4")).toBe("#cdd6f4");
    expect(parseHexColorParam("0aBc9F")).toBe("#0abc9f");
    expect(parseHexColorParam("000000")).toBe("#000000");
    expect(parseHexColorParam("FFFFFF")).toBe("#ffffff");
  });

  it("strictly rejects invalid, malformed, and CSS-injection values", () => {
    const invalid = [
      "",
      null,
      undefined,
      "red",
      "#123456",
      "123456;background:red",
      "123456 !important",
      "12345",
      "1234567",
      "123",
      "12345678",
      "zzzzzz",
      " 123456",
      "123456 ",
      "123456\n",
      "rgb(0,0,0)",
      "var(--bg)",
      "url(javascript:alert(1))",
    ];
    for (const value of invalid) {
      expect(parseHexColorParam(value)).toBeNull();
    }
  });
});

describe("parsePaletteParams", () => {
  it("parses all 6 valid keys, prefers hash over search, and falls back to search when omitted or invalid in hash", () => {
    const hashParams = new URLSearchParams(
      "bg=1E1E2E&panel=181825&raised=invalid&line=45475a&fg=cdd6f4",
    );
    const searchParams = new URLSearchParams(
      "bg=000000&raised=313244&dim=A6ADC8",
    );
    expect(parsePaletteParams(hashParams, searchParams)).toEqual({
      bg: "#1e1e2e",
      panel: "#181825",
      raised: "#313244",
      line: "#45475a",
      fg: "#cdd6f4",
      dim: "#a6adc8",
    });
  });

  it("ignores invalid/injection params while keeping valid siblings", () => {
    const params = new URLSearchParams(
      "bg=red&panel=%23123456&raised=123456;background:red&line=12345&fg=zzzzzz&dim=a6adc8",
    );
    expect(parsePaletteParams(params, null)).toEqual({
      dim: "#a6adc8",
    });
  });

  it("returns an empty object when no valid palette params are present", () => {
    expect(parsePaletteParams(null, null)).toEqual({});
    expect(parsePaletteParams(new URLSearchParams("theme=dark&embed=1"), new URLSearchParams())).toEqual(
      {},
    );
  });
});

describe("buildPaletteCssVars", () => {
  it("maps a full 6-color palette to all 21 exact surface, typography, and derived color-mix vars", () => {
    const vars = buildPaletteCssVars({
      bg: "#1e1e2e",
      panel: "#181825",
      raised: "#313244",
      line: "#45475a",
      fg: "#cdd6f4",
      dim: "#a6adc8",
    });

    expect(vars).toEqual({
      "--bg": "#1e1e2e",
      "--chrome": "#1e1e2e",
      "--on-primary": "#1e1e2e",
      "--panel": "#181825",
      "--input": "#181825",
      "--code": "color-mix(in srgb, #181825 93%, #cdd6f4)",
      "--raised": "#313244",
      "--bubble": "color-mix(in srgb, #1e1e2e 93%, #cdd6f4)",
      "--code-word": "color-mix(in srgb, #1e1e2e 91%, #cdd6f4)",
      "--line": "#45475a",
      "--line-strong": "color-mix(in srgb, #45475a 75%, #cdd6f4)",
      "--strong": "#cdd6f4",
      "--text": "color-mix(in srgb, #cdd6f4 92%, #1e1e2e)",
      "--primary": "#cdd6f4",
      "--row-hover": "color-mix(in srgb, #cdd6f4 5%, transparent)",
      "--hover": "color-mix(in srgb, #cdd6f4 9%, transparent)",
      "--hair": "color-mix(in srgb, #cdd6f4 10%, transparent)",
      "--hair-strong": "color-mix(in srgb, #cdd6f4 16%, transparent)",
      "--bubble-line": "color-mix(in srgb, #cdd6f4 8%, transparent)",
      "--dim": "#a6adc8",
      "--faint": "color-mix(in srgb, #a6adc8 78%, #1e1e2e)",
    });
    expect(Object.keys(vars).sort()).toEqual([...MANAGED_PALETTE_CSS_VARS].sort());
  });

  it("handles partial palettes with clean non-mixed fallbacks when companion tokens are omitted", () => {
    // line without fg -> --line-strong equals line
    expect(buildPaletteCssVars({ line: "#d3cbb7" })).toEqual({
      "--line": "#d3cbb7",
      "--line-strong": "#d3cbb7",
    });

    // fg without bg -> --text equals fg, alpha mixes still computed
    expect(buildPaletteCssVars({ fg: "#073642" })).toEqual({
      "--strong": "#073642",
      "--text": "#073642",
      "--primary": "#073642",
      "--row-hover": "color-mix(in srgb, #073642 5%, transparent)",
      "--hover": "color-mix(in srgb, #073642 9%, transparent)",
      "--hair": "color-mix(in srgb, #073642 10%, transparent)",
      "--hair-strong": "color-mix(in srgb, #073642 16%, transparent)",
      "--bubble-line": "color-mix(in srgb, #073642 8%, transparent)",
    });

    // dim without bg -> --faint equals dim
    expect(buildPaletteCssVars({ dim: "#586e75" })).toEqual({
      "--dim": "#586e75",
      "--faint": "#586e75",
    });

    // bg alone -> only bg tokens
    expect(buildPaletteCssVars({ bg: "#fdf6e3" })).toEqual({
      "--bg": "#fdf6e3",
      "--chrome": "#fdf6e3",
      "--on-primary": "#fdf6e3",
    });

    // panel & raised without fg -> direct non-mixed fallbacks
    expect(buildPaletteCssVars({ panel: "#fcfcfd", raised: "#ffffff" })).toEqual({
      "--panel": "#fcfcfd",
      "--input": "#fcfcfd",
      "--code": "#fcfcfd",
      "--raised": "#ffffff",
      "--bubble": "#ffffff",
      "--code-word": "#ffffff",
    });

    // raised + fg without bg -> mixes raised toward fg
    expect(buildPaletteCssVars({ raised: "#ffffff", fg: "#15171b" })).toMatchObject({
      "--raised": "#ffffff",
      "--bubble": "color-mix(in srgb, #ffffff 93%, #15171b)",
      "--code-word": "color-mix(in srgb, #ffffff 91%, #15171b)",
    });
  });

  it("keeps bg/panel/raised exact while deriving distinct --code, --code-word, and --bubble for Flutter Light & Dark palettes", () => {
    const flutterLight = buildPaletteCssVars({
      bg: "#f6f7f9",
      panel: "#fcfcfd",
      raised: "#ffffff",
      line: "#e2e5ec",
      fg: "#15171b",
      dim: "#666e7d",
    });
    expect(flutterLight["--bg"]).toBe("#f6f7f9");
    expect(flutterLight["--panel"]).toBe("#fcfcfd");
    expect(flutterLight["--raised"]).toBe("#ffffff");
    expect(flutterLight["--code"]).toBe("color-mix(in srgb, #fcfcfd 93%, #15171b)");
    expect(flutterLight["--code"]).not.toBe(flutterLight["--panel"]);
    expect(flutterLight["--code-word"]).toBe("color-mix(in srgb, #f6f7f9 91%, #15171b)");
    expect(flutterLight["--code-word"]).not.toBe(flutterLight["--raised"]);
    expect(flutterLight["--code-word"]).not.toBe(flutterLight["--bg"]);
    expect(flutterLight["--bubble"]).toBe("color-mix(in srgb, #f6f7f9 93%, #15171b)");
    expect(flutterLight["--bubble"]).not.toBe(flutterLight["--raised"]);

    const flutterDark = buildPaletteCssVars({
      bg: "#15171b",
      panel: "#1b1e24",
      raised: "#22262e",
      line: "#2d323d",
      fg: "#f4f7fb",
      dim: "#98a1b2",
    });
    expect(flutterDark["--bg"]).toBe("#15171b");
    expect(flutterDark["--panel"]).toBe("#1b1e24");
    expect(flutterDark["--raised"]).toBe("#22262e");
    expect(flutterDark["--code"]).toBe("color-mix(in srgb, #1b1e24 93%, #f4f7fb)");
    expect(flutterDark["--code"]).not.toBe(flutterDark["--panel"]);
    expect(flutterDark["--code-word"]).toBe("color-mix(in srgb, #15171b 91%, #f4f7fb)");
    expect(flutterDark["--bubble"]).toBe("color-mix(in srgb, #15171b 93%, #f4f7fb)");
  });

  it("returns empty map for empty or invalid direct inputs and never emits semantic tokens", () => {
    expect(buildPaletteCssVars({})).toEqual({});
    expect(
      buildPaletteCssVars({
        bg: "red",
        panel: "123456",
        raised: "#123456;background:red",
        line: "#12345",
        fg: "#zzzzzz",
        dim: "var(--bg)",
      }),
    ).toEqual({});
  });
});

describe("applyPaletteOverrides & palettesEqual", () => {
  it("sets active vars, removes omitted vars cleanly, and preserves unrelated inline CSS vars", () => {
    const { style, props, removeCalls } = createFakeStyle({
      "--app-height": "460px",
      "--app-top": "0px",
    });

    // 1. Apply full Catppuccin Mocha palette
    applyPaletteOverrides(
      {
        bg: "#1e1e2e",
        panel: "#181825",
        raised: "#313244",
        line: "#45475a",
        fg: "#cdd6f4",
        dim: "#a6adc8",
      },
      style,
    );
    expect(props.get("--bg")).toBe("#1e1e2e");
    expect(props.get("--text")).toBe("color-mix(in srgb, #cdd6f4 92%, #1e1e2e)");
    expect(props.get("--app-height")).toBe("460px");
    expect(removeCalls).toEqual([]);

    // 2. Navigate to partial palette (only bg + dim) -> clears panel/raised/line/fg vars
    applyPaletteOverrides({ bg: "#fdf6e3", dim: "#586e75" }, style);
    expect(props.get("--bg")).toBe("#fdf6e3");
    expect(props.get("--chrome")).toBe("#fdf6e3");
    expect(props.get("--on-primary")).toBe("#fdf6e3");
    expect(props.get("--dim")).toBe("#586e75");
    expect(props.get("--faint")).toBe("color-mix(in srgb, #586e75 78%, #fdf6e3)");
    expect(props.has("--panel")).toBe(false);
    expect(props.has("--raised")).toBe(false);
    expect(props.has("--line")).toBe(false);
    expect(props.has("--strong")).toBe(false);
    expect(props.has("--text")).toBe(false);
    expect(props.get("--app-height")).toBe("460px");

    // 3. Navigate back to standalone (empty palette) -> removes all 21 managed vars
    removeCalls.length = 0;
    applyPaletteOverrides({}, style);
    expect(removeCalls).toEqual([...MANAGED_PALETTE_CSS_VARS]);
    for (const prop of MANAGED_PALETTE_CSS_VARS) {
      expect(props.has(prop)).toBe(false);
    }
    expect(props.get("--app-height")).toBe("460px");
    expect(props.get("--app-top")).toBe("0px");
  });

  it("compares palette equality across all 6 keys", () => {
    expect(palettesEqual({}, {})).toBe(true);
    expect(palettesEqual({ bg: "#1e1e2e" }, { bg: "#1e1e2e" })).toBe(true);
    expect(palettesEqual({ bg: "#1e1e2e" }, { bg: "#fdf6e3" })).toBe(false);
    expect(palettesEqual({ bg: "#1e1e2e" }, { bg: "#1e1e2e", dim: "#a6adc8" })).toBe(false);
  });
});

describe("web/index.html pre-paint inline script parity", () => {
  const html = readFileSync(join(import.meta.dir, "..", "web", "index.html"), "utf8");

  function runPrePaintScript(opts: {
    search?: string;
    hash?: string;
    savedTheme?: string | null;
    prefersDark?: boolean;
  }) {
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(scriptMatch).not.toBeNull();
    const scriptBody = scriptMatch![1]!;

    const { style, props } = createFakeStyle();
    const dataset: Record<string, string> = {};
    const storageWrites: Array<[string, string]> = [];
    const fakeWindow = {
      location: {
        search: opts.search ?? "",
        hash: opts.hash ?? "",
      },
      matchMedia: () => ({ matches: Boolean(opts.prefersDark) }),
    };
    const fakeDocument = {
      documentElement: { dataset, style },
    };
    const fakeLocalStorage = {
      getItem: (k: string) => (k === "tunn-chat-theme" ? (opts.savedTheme ?? null) : null),
      setItem: (k: string, v: string) => {
        storageWrites.push([k, v]);
      },
    };

    const fn = new Function("window", "document", "localStorage", "URLSearchParams", scriptBody);
    fn(fakeWindow, fakeDocument, fakeLocalStorage, URLSearchParams);

    return {
      theme: dataset.theme,
      vars: Object.fromEntries(props.entries()),
      storageWrites,
    };
  }

  it("places inline pre-paint script strictly before /app.css", () => {
    const scriptEnd = html.indexOf("</script>");
    const cssLink = html.indexOf('<link rel="stylesheet" href="/app.css"');
    expect(scriptEnd).toBeGreaterThan(0);
    expect(cssLink).toBeGreaterThan(scriptEnd);
  });

  it("matches buildPaletteCssVars byte-for-byte across Catppuccin, Solarized, partial, fallback, injection, and standalone URLs", () => {
    const cases = [
      {
        name: "Catppuccin Mocha dark hash",
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/t177?theme=dark&bg=1e1e2e&panel=181825&raised=313244&line=45475a&fg=cdd6f4&dim=a6adc8",
        expectedTheme: "dark",
      },
      {
        name: "Flutter Light hash",
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/t1?theme=light&bg=f6f7f9&panel=fcfcfd&raised=ffffff&line=e2e5ec&fg=15171b&dim=666e7d",
        expectedTheme: "light",
      },
      {
        name: "Solarized Light hash",
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/t177?theme=light&bg=FDF6E3&panel=EEE8D5&raised=FFFFFF&line=D3CBB7&fg=073642&dim=586E75",
        expectedTheme: "light",
      },
      {
        name: "Partial hash with search fallback",
        pathname: "/pane/t1",
        search: "?bg=112233&dim=445566&theme=dark",
        hash: "#/pane/t1?line=778899",
        expectedTheme: "dark",
      },
      {
        name: "Partial without companion bg/fg",
        pathname: "/",
        search: "",
        hash: "#/pane/t1?theme=light&line=aabbcc&fg=112233&dim=445566",
        expectedTheme: "light",
      },
      {
        name: "Injection / invalid tokens ignored",
        pathname: "/",
        search: "?embed=1",
        hash: "#/pane/t1?theme=dark&bg=red&panel=%23123456&raised=123456;background:red&line=12345&fg=zzzzzz",
        expectedTheme: "dark",
      },
      {
        name: "Standalone default (no palette params)",
        pathname: "/",
        search: "",
        hash: "",
        expectedTheme: "light",
      },
    ];

    for (const tc of cases) {
      const result = runPrePaintScript({ search: tc.search, hash: tc.hash });
      const route = parseRouteFromLocation({
        pathname: tc.pathname,
        search: tc.search,
        hash: tc.hash,
      });
      const expectedVars = buildPaletteCssVars(route.palette);

      expect(result.theme).toBe(tc.expectedTheme);
      expect(result.vars).toEqual(expectedVars);
      expect(result.storageWrites).toEqual([]);
    }
  });
});
