import { addressIn } from "./ovis/address.ts";
import { isPath, pageIn } from "./ovis/paths.ts";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_EXTERNAL_HREF_RE = /^(?:https?:\/\/|mailto:)/i;
const FILE_HREF_RE = /^file:\/\//i;
const FILE_LINE_HASH_RE = /^L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;

const MAX_URL_LENGTH = 2000;

// Linear-time fixed-literal start token matcher (no nested quantifiers, ReDoS-safe).
// Covers http(s)://, file://, mailto:, www., bare localhost:PORT, and bare IPv4:PORT.
const CANDIDATE_START_RE =
  /(?:https?:\/\/|file:\/\/(?:\/|localhost\/|~\/)|mailto:|www\.|localhost:\d{1,5}|\d{1,3}(?:\.\d{1,3}){3}:\d{1,5})/gi;

// Characters that cannot immediately precede a link start (unless preceded by \n, \r, or \t).
const FORBIDDEN_BEFORE_RE = /[\w/.@-]/;

// Stop scanning at whitespace, control chars, quotes, brackets/delimiters, ellipsis, and CJK / full-width chars.
const STOP_CHAR_RE =
  /[\s\u0000-\u001f\u007f-\u009f<>"'`|\\^{}\u2018\u2019\u201c\u201d\u00ab\u00bb\u2026\u2e80-\u303f\u3040-\u30ff\u3100-\u31ff\u3200-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{20000}-\u{2fa1f}]/u;

// Trailing sentence punctuation stripped from candidate URLs.
const TRAILING_PUNCT_RE = /[.,:;!?*~([]$/;

// Template / interpolation patterns that must never be linkified.
const DOLLAR_TEMPLATE_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|\(|\{)/;
const NON_HEX_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;
const TRAILING_BRACE_PLACEHOLDER_RE = /^\{[^{}\s]+\}/;
const TRAILING_ANGLE_PLACEHOLDER_RE = /^<(?!br\b|hr\b)[A-Za-z_][A-Za-z0-9_.:-]*>/i;

const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\]$/;
const VALID_DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const VALID_TLD_RE = /^(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]{2,})$/;
const EMBEDDED_SCHEME_RE = /^https?:\/\//i;
const BARE_HOST_PORT_RE = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/i;

export interface AddressMatch {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly href: string;
  readonly kind: "url" | "file";
  readonly copyPath?: string;
}

export type LinkedSegment =
  | { readonly kind: "text"; readonly start: number; readonly end: number; readonly raw: string }
  | AddressMatch;

export function resolveMarkdownHref(rawHref: string, embed: boolean): string | undefined {
  if (!rawHref || CONTROL_CHAR_RE.test(rawHref)) return undefined;
  if (SAFE_EXTERNAL_HREF_RE.test(rawHref)) return rawHref;
  if (embed && FILE_HREF_RE.test(rawHref)) {
    const rest = rawHref.slice("file://".length);
    const pathPart = rest.split(/[?#]/, 1)[0] ?? "";
    if (!/[^/\s]/.test(pathPart)) return undefined;
    return `/__tunn_file?uri=${encodeURIComponent(rawHref)}`;
  }
  return undefined;
}

/**
 * Decode a valid `file://...` URI into a clean copyable local path for desktop browsers,
 * converting `#L12` / `#L12-L34` line anchors into `:12` / `:12-34`.
 */
export function parseFileUriForCopy(rawHref: string): string | null {
  if (!rawHref || CONTROL_CHAR_RE.test(rawHref) || !FILE_HREF_RE.test(rawHref)) {
    return null;
  }
  const rest = rawHref.slice("file://".length);
  const hashIdx = rest.indexOf("#");
  const beforeHash = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const hash = hashIdx >= 0 ? rest.slice(hashIdx + 1) : "";
  const rawPath = beforeHash.split("?", 1)[0] ?? "";
  if (!/[^/\s]/.test(rawPath)) return null;

  let pathText = rawPath;
  if (pathText.toLowerCase().startsWith("localhost/")) {
    pathText = pathText.slice("localhost".length);
  }
  try {
    pathText = decodeURIComponent(pathText);
  } catch {
    // Keep raw path if percent-encoding is malformed
  }
  if (CONTROL_CHAR_RE.test(pathText)) return null;
  if (/^\/[A-Za-z]:\//.test(pathText)) {
    pathText = pathText.slice(1);
  }

  const lineMatch = FILE_LINE_HASH_RE.exec(hash);
  if (lineMatch) {
    const startLine = lineMatch[1]!;
    const endLine = lineMatch[2];
    return endLine ? `${pathText}:${startLine}-${endLine}` : `${pathText}:${startLine}`;
  }
  return pathText;
}

/**
 * Validate a non-URI local file path (using Ovis `isPath`) for desktop click-to-copy,
 * converting `#L12` / `#L12-L34` anchors to `:12` / `:12-34`.
 */
export function parseLocalPathForCopy(rawHref: string): string | null {
  if (!rawHref || CONTROL_CHAR_RE.test(rawHref)) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(rawHref) && !/^[a-z]:[\\/]/i.test(rawHref)) {
    return null;
  }
  if (!isPath(rawHref)) return null;
  const hashIdx = rawHref.indexOf("#");
  if (hashIdx < 0) return rawHref;
  const pathText = rawHref.slice(0, hashIdx);
  const hash = rawHref.slice(hashIdx + 1);
  const lineMatch = FILE_LINE_HASH_RE.exec(hash);
  if (lineMatch) {
    const startLine = lineMatch[1]!;
    const endLine = lineMatch[2];
    return endLine ? `${pathText}:${startLine}-${endLine}` : `${pathText}:${startLine}`;
  }
  return rawHref;
}

function mayBegin(text: string, start: number, allowedBoundary: number): boolean {
  if (start === 0 || start === allowedBoundary) return true;
  const prev = text[start - 1]!;
  if (prev === "n" || prev === "r" || prev === "t") {
    let slashes = 0;
    for (let i = start - 2; i >= 0 && text[i] === "\\"; i--) {
      slashes++;
    }
    if (slashes % 2 === 1) return true;
  }
  return !FORBIDDEN_BEFORE_RE.test(prev);
}

function countChar(str: string, target: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === target) count++;
  }
  return count;
}

function trimCandidate(raw: string): string {
  let out = raw;
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last === ")") {
      if (countChar(out, ")") > countChar(out, "(")) {
        out = out.slice(0, -1);
        continue;
      }
      break;
    }
    if (last === "]") {
      if (countChar(out, "]") > countChar(out, "[")) {
        out = out.slice(0, -1);
        continue;
      }
      break;
    }
    if (TRAILING_PUNCT_RE.test(last)) {
      out = out.slice(0, -1);
      continue;
    }
    break;
  }
  return out;
}

function isValidIpv4(host: string): boolean {
  if (!IPV4_RE.test(host)) return false;
  return host.split(".").every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isValidDomainHost(host: string, requireMultiLabel: boolean): boolean {
  if (!host || host.includes("*") || host.includes("..")) return false;
  if (host.startsWith(".") || host.endsWith(".")) return false;
  const lower = host.toLowerCase();
  if (lower === "localhost") return !requireMultiLabel;
  if (isValidIpv4(host) || IPV6_HOST_RE.test(host)) return !requireMultiLabel;

  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (requireMultiLabel && labels.length < 3) return false;
  for (const label of labels) {
    if (!label || label.length > 63 || !VALID_DOMAIN_LABEL_RE.test(label)) {
      return false;
    }
  }
  const tld = labels[labels.length - 1]!;
  return VALID_TLD_RE.test(tld);
}

function isValidWebUrl(href: string, isWww: boolean): boolean {
  if (href.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(href)) return false;
  if (typeof URL.canParse === "function" && !URL.canParse(href)) return false;
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname;
  if (!host || host.includes("*")) return false;
  if (isWww) {
    return isValidDomainHost(host, true);
  }
  if (host.toLowerCase() === "localhost") return true;
  if (isValidIpv4(host) || IPV6_HOST_RE.test(host)) return true;
  if (host.includes(".")) {
    return isValidDomainHost(host, false);
  }
  // Allow single-label intranet hostname only when an explicit port is specified (e.g. http://tinybox:8080)
  return Boolean(parsed.port) && VALID_DOMAIN_LABEL_RE.test(host);
}

function isValidMailto(raw: string): boolean {
  if (raw.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(raw)) return false;
  const rest = raw.slice("mailto:".length);
  const addr = rest.split("?", 1)[0] ?? "";
  const atIdx = addr.indexOf("@");
  if (atIdx <= 0 || addr.indexOf("@", atIdx + 1) !== -1) return false;
  const local = addr.slice(0, atIdx);
  const domain = addr.slice(atIdx + 1);
  if (!local || !domain || /\s/.test(local)) return false;
  return isValidDomainHost(domain, false) || domain.toLowerCase() === "localhost";
}

function hasTemplatePlaceholder(raw: string, afterScan: string): boolean {
  if (DOLLAR_TEMPLATE_RE.test(raw)) return true;
  if (NON_HEX_PERCENT_RE.test(raw)) return true;
  if (TRAILING_BRACE_PLACEHOLDER_RE.test(afterScan)) return true;
  if (TRAILING_ANGLE_PLACEHOLDER_RE.test(afterScan)) return true;
  return false;
}

/**
 * Scan arbitrary plain text for safe, clickable links (`http://`, `https://`, `www.`, `mailto:`, `file:///`,
 * bare `localhost:PORT`, and bare `IPv4:PORT`).
 * Linear-time / ReDoS-safe, CJK-boundary-aware (via Ovis `addressIn`), balanced-bracket-aware, and template-placeholder-resistant.
 */
export function addressesIn(text: string, cut = false): AddressMatch[] {
  if (!text) return [];
  const results: AddressMatch[] = [];
  CANDIDATE_START_RE.lastIndex = 0;

  let lastEnd = 0;
  let allowedBoundary = -1;
  let match: RegExpExecArray | null;

  while ((match = CANDIDATE_START_RE.exec(text)) !== null) {
    const start = match.index;
    const prefix = match[0];
    if (start < lastEnd) continue;
    if (!mayBegin(text, start, allowedBoundary)) continue;

    const lowerPrefix = prefix.toLowerCase();
    const isHttp = lowerPrefix === "http://" || lowerPrefix === "https://";
    const isWww = lowerPrefix === "www.";
    const isMailto = lowerPrefix === "mailto:";
    const isFile = lowerPrefix.startsWith("file://");
    const isBareHost = !isHttp && !isWww && !isMailto && !isFile && BARE_HOST_PORT_RE.test(prefix);

    let i = start + prefix.length;
    const limit = Math.min(text.length, start + MAX_URL_LENGTH + 1);
    let inQueryOrHash = false;
    let stoppedAtScheme = false;
    const openStack: string[] = [];

    while (i < limit) {
      // Stop before a second concatenated http(s):// outside query/fragment unless preceded by /
      if (
        (isHttp || isWww || isBareHost) &&
        !inQueryOrHash &&
        i > start + prefix.length &&
        (text[i] === "h" || text[i] === "H") &&
        text[i - 1] !== "/" &&
        EMBEDDED_SCHEME_RE.test(text.slice(i, i + 8))
      ) {
        stoppedAtScheme = true;
        break;
      }

      const cp = text.codePointAt(i)!;
      const charLen = cp > 0xffff ? 2 : 1;
      const ch = charLen === 1 ? text[i]! : text.slice(i, i + 2);

      if (STOP_CHAR_RE.test(ch)) {
        break;
      }
      if (ch === "(") {
        openStack.push(")");
      } else if (ch === "[") {
        openStack.push("]");
      } else if (ch === ")" || ch === "]") {
        if (openStack.pop() !== ch) {
          break;
        }
      }
      if (ch === "?" || ch === "#") {
        inQueryOrHash = true;
      }
      i += charLen;
    }

    const scanEnd = i;
    const rawBeforeTrim = text.slice(start, scanEnd);

    // Reject overlong URLs and skip the remainder of this uninterrupted run in O(N) total time
    if (rawBeforeTrim.length > MAX_URL_LENGTH) {
      let skip = scanEnd;
      while (skip < text.length) {
        const cp = text.codePointAt(skip)!;
        const charLen = cp > 0xffff ? 2 : 1;
        const ch = charLen === 1 ? text[skip]! : text.slice(skip, skip + 2);
        if (STOP_CHAR_RE.test(ch) || ch === ")" || ch === "]") break;
        skip += charLen;
      }
      CANDIDATE_START_RE.lastIndex = skip;
      continue;
    }

    // If the text itself is truncated at its end, do not linkify an address that runs to the very end
    if (cut && scanEnd === text.length) {
      continue;
    }

    const afterAddress = isFile ? rawBeforeTrim : addressIn(rawBeforeTrim);
    const trimmed = trimCandidate(afterAddress);
    if (!isBareHost && trimmed.length <= prefix.length) continue;
    if (trimmed.length === 0) continue;

    const end = start + trimmed.length;

    // Reject truncated ellipsis URLs (e.g. https://example.com/foo..., (see https://example.com/foo...), or https://example.com/foo…)
    if (
      text.slice(end, end + 3) === "..." ||
      text[end] === "\u2026" ||
      rawBeforeTrim.endsWith("...") ||
      text[scanEnd] === "\u2026"
    ) {
      continue;
    }

    const afterScan = text.slice(scanEnd, scanEnd + 128);
    if (hasTemplatePlaceholder(trimmed, afterScan)) {
      continue;
    }

    if (isFile) {
      const copyPath = parseFileUriForCopy(trimmed);
      if (!copyPath) continue;
      results.push({
        start,
        end,
        raw: trimmed,
        href: trimmed,
        kind: "file",
        copyPath,
      });
      lastEnd = end;
      allowedBoundary = stoppedAtScheme ? scanEnd : -1;
      CANDIDATE_START_RE.lastIndex = stoppedAtScheme ? scanEnd : end;
      continue;
    }

    if (isMailto) {
      if (!isValidMailto(trimmed)) continue;
      results.push({
        start,
        end,
        raw: trimmed,
        href: trimmed,
        kind: "url",
      });
      lastEnd = end;
      allowedBoundary = -1;
      CANDIDATE_START_RE.lastIndex = end;
      continue;
    }

    const href = isWww ? `https://${trimmed}` : isBareHost ? pageIn(trimmed) : trimmed;
    if (!isValidWebUrl(href, isWww)) continue;

    results.push({
      start,
      end,
      raw: trimmed,
      href,
      kind: "url",
    });
    lastEnd = end;
    allowedBoundary = stoppedAtScheme ? scanEnd : -1;
    CANDIDATE_START_RE.lastIndex = stoppedAtScheme ? scanEnd : end;
  }

  return results;
}

/**
 * Partition `text` into contiguous, non-overlapping plain-text and link segments
 * whose `.raw` values concatenate back to the exact original `text`.
 */
export function tokenizeLinkedText(text: string, cut = false): LinkedSegment[] {
  if (!text) return [];
  const matches = addressesIn(text, cut);
  if (matches.length === 0) {
    return [{ kind: "text", start: 0, end: text.length, raw: text }];
  }
  const segments: LinkedSegment[] = [];
  let cursor = 0;
  for (const m of matches) {
    if (m.start > cursor) {
      segments.push({
        kind: "text",
        start: cursor,
        end: m.start,
        raw: text.slice(cursor, m.start),
      });
    }
    segments.push(m);
    cursor = m.end;
  }
  if (cursor < text.length) {
    segments.push({
      kind: "text",
      start: cursor,
      end: text.length,
      raw: text.slice(cursor),
    });
  }
  return segments;
}
