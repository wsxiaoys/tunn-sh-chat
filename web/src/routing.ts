import { type PaletteOverrides, parsePaletteParams } from "./palette.ts";

export type { PaletteOverrides } from "./palette.ts";

export type Theme = "dark" | "light";

export interface RouteLocation {
  pathname: string;
  search: string;
  hash: string;
}

export interface ParsedRoute {
  paneId: string | null;
  embed: boolean;
  themeParam: Theme | null;
  palette: PaletteOverrides;
}

const PANE_ROUTE_RE = /^\/pane\/([^/]+)$/;

function decodePaneSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseThemeParam(raw: string | null): Theme | null {
  return raw === "dark" || raw === "light" ? raw : null;
}

function splitHash(hash: string): { path: string; query: string } {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const qIdx = raw.indexOf("?");
  if (qIdx < 0) return { path: raw, query: "" };
  return { path: raw.slice(0, qIdx), query: raw.slice(qIdx + 1) };
}

/**
 * Pure parser for both hash routes (`/?embed=1#/pane/:id?theme=dark&bg=...`)
 * and legacy path routes (`/pane/:id?embed=1&theme=dark`).
 *
 * Hash route segments and query params take precedence over pathname/search
 * when present while remaining 100% backward-compatible with path routing.
 */
export function parseRouteFromLocation(loc: RouteLocation): ParsedRoute {
  const searchParams = new URLSearchParams(loc.search);
  const { path: hashPath, query: hashQuery } = splitHash(loc.hash);
  const hashParams = hashQuery ? new URLSearchParams(hashQuery) : null;

  const rawEmbed = hashParams?.get("embed") ?? searchParams.get("embed");
  const embed = rawEmbed === "1" || rawEmbed === "true";

  const themeParam =
    parseThemeParam(hashParams?.get("theme") ?? null) ??
    parseThemeParam(searchParams.get("theme"));

  const palette = parsePaletteParams(hashParams, searchParams);

  const hashMatch = PANE_ROUTE_RE.exec(hashPath);
  const pathMatch = hashMatch ? null : PANE_ROUTE_RE.exec(loc.pathname);
  const rawSegment = hashMatch?.[1] ?? pathMatch?.[1] ?? null;
  const paneId = rawSegment ? decodePaneSegment(rawSegment) : null;

  return { paneId, embed, themeParam, palette };
}

/**
 * Returns true if the current hash represents an active SPA hash route
 * (`#/` or `#/pane/:id`, optionally with `?query`).
 */
export function isHashRoute(hash: string): boolean {
  const { path } = splitHash(hash);
  return path === "/" || PANE_ROUTE_RE.test(path);
}

/**
 * Builds the next hash string (`#/pane/:encodedId[?existingHashQuery]`)
 * while preserving any existing hash query parameters (such as `?theme=dark&bg=...`).
 */
export function buildHashPaneRoute(paneId: string, currentHash: string): string {
  const { query } = splitHash(currentHash);
  const suffix = query ? `?${query}` : "";
  return `#/pane/${encodeURIComponent(paneId)}${suffix}`;
}
