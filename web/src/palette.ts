export const PALETTE_KEYS = ["bg", "panel", "raised", "line", "fg", "dim"] as const;
export type PaletteKey = (typeof PALETTE_KEYS)[number];

/**
 * Validated, normalized (`#rrggbb`) optional palette overrides parsed from URL params.
 * Omitted keys fall back to the active `[data-theme="dark|light"]` default Ovis tokens.
 */
export interface PaletteOverrides {
  bg?: string;
  panel?: string;
  raised?: string;
  line?: string;
  fg?: string;
  dim?: string;
}

export const MANAGED_PALETTE_CSS_VARS = [
  "--bg",
  "--chrome",
  "--on-primary",
  "--panel",
  "--input",
  "--code",
  "--raised",
  "--bubble",
  "--code-word",
  "--line",
  "--line-strong",
  "--strong",
  "--text",
  "--primary",
  "--row-hover",
  "--hover",
  "--hair",
  "--hair-strong",
  "--bubble-line",
  "--dim",
  "--faint",
] as const;

export type ManagedPaletteCssVar = (typeof MANAGED_PALETTE_CSS_VARS)[number];

export interface StyleDeclarationLike {
  setProperty(property: string, value: string): void;
  removeProperty(property: string): string | void;
}

const RAW_HEX6_RE = /^[0-9a-fA-F]{6}$/;
const NORMALIZED_HEX6_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * Strictly parses a raw 6-digit hex URL query param (no `#` prefix, no whitespace,
 * no CSS tokens) and normalizes it to lowercase `#rrggbb`.
 */
export function parseHexColorParam(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !RAW_HEX6_RE.test(raw)) return null;
  return `#${raw.toLowerCase()}`;
}

/**
 * Parses the 6 optional hex color params (`bg`, `panel`, `raised`, `line`, `fg`, `dim`)
 * from hash query params (preferred) with fallback to search query params.
 */
export function parsePaletteParams(
  hashParams: URLSearchParams | null,
  searchParams: URLSearchParams | null,
): PaletteOverrides {
  const palette: PaletteOverrides = {};
  for (const key of PALETTE_KEYS) {
    const value =
      parseHexColorParam(hashParams?.get(key)) ?? parseHexColorParam(searchParams?.get(key));
    if (value) {
      palette[key] = value;
    }
  }
  return palette;
}

export function palettesEqual(a: PaletteOverrides, b: PaletteOverrides): boolean {
  for (const key of PALETTE_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function normalizeSafeCssHex(value: string | undefined): string | null {
  if (typeof value !== "string" || !NORMALIZED_HEX6_RE.test(value)) return null;
  return value.toLowerCase();
}

/**
 * Maps validated palette overrides to CSS custom properties on `:root`.
 * Semantic status/diff/alert tokens remain governed by `[data-theme="dark|light"]`.
 */
export function buildPaletteCssVars(
  palette: PaletteOverrides,
): Partial<Record<ManagedPaletteCssVar, string>> {
  const bg = normalizeSafeCssHex(palette.bg);
  const panel = normalizeSafeCssHex(palette.panel);
  const raised = normalizeSafeCssHex(palette.raised);
  const line = normalizeSafeCssHex(palette.line);
  const fg = normalizeSafeCssHex(palette.fg);
  const dim = normalizeSafeCssHex(palette.dim);

  const vars: Partial<Record<ManagedPaletteCssVar, string>> = {};

  if (bg) {
    vars["--bg"] = bg;
    vars["--chrome"] = bg;
    vars["--on-primary"] = bg;
  }

  if (panel) {
    vars["--panel"] = panel;
    vars["--input"] = panel;
    vars["--code"] = fg ? `color-mix(in srgb, ${panel} 93%, ${fg})` : panel;
  }

  if (raised) {
    vars["--raised"] = raised;
    vars["--bubble"] = fg ? `color-mix(in srgb, ${bg ?? raised} 93%, ${fg})` : raised;
    vars["--code-word"] = fg ? `color-mix(in srgb, ${bg ?? raised} 91%, ${fg})` : raised;
  }

  if (line) {
    vars["--line"] = line;
    vars["--line-strong"] = fg ? `color-mix(in srgb, ${line} 75%, ${fg})` : line;
  }

  if (fg) {
    vars["--strong"] = fg;
    vars["--text"] = bg ? `color-mix(in srgb, ${fg} 92%, ${bg})` : fg;
    vars["--primary"] = fg;
    vars["--row-hover"] = `color-mix(in srgb, ${fg} 5%, transparent)`;
    vars["--hover"] = `color-mix(in srgb, ${fg} 9%, transparent)`;
    vars["--hair"] = `color-mix(in srgb, ${fg} 10%, transparent)`;
    vars["--hair-strong"] = `color-mix(in srgb, ${fg} 16%, transparent)`;
    vars["--bubble-line"] = `color-mix(in srgb, ${fg} 8%, transparent)`;
  }

  if (dim) {
    vars["--dim"] = dim;
    vars["--faint"] = bg ? `color-mix(in srgb, ${dim} 78%, ${bg})` : dim;
  }

  return vars;
}

/**
 * Applies active palette overrides onto `document.documentElement.style` and cleanly
 * removes any omitted managed CSS variables so default Ovis tokens take effect.
 * Never persists anything to localStorage.
 */
export function applyPaletteOverrides(
  palette: PaletteOverrides,
  target?: StyleDeclarationLike,
): void {
  const style = target ?? (typeof document !== "undefined" ? document.documentElement.style : null);
  if (!style) return;
  const vars = buildPaletteCssVars(palette);
  for (const prop of MANAGED_PALETTE_CSS_VARS) {
    const value = vars[prop];
    if (value !== undefined) {
      style.setProperty(prop, value);
    } else {
      style.removeProperty(prop);
    }
  }
}
