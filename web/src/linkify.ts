import { addressIn } from "./ovis/address.ts";
import { isPath, isSure, pageIn } from "./ovis/paths.ts";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_EXTERNAL_HREF_RE = /^(?:https?:\/\/|mailto:)/i;
const FILE_HREF_RE = /^file:\/\//i;
const FILE_LINE_HASH_RE = /^L(\d+)(?:(?::(\d+))|(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?)$/i;
const TRAILING_LINE_COL_RE = /:(\d+)(?::(\d+))?$/;
const PLAIN_HASH_ANCHOR_RE = /^#L(\d+)(?:(?:-L?(\d+))|(?::(\d+)))?/;
const PLAIN_COLON_ANCHOR_RE = /^:(\d+)(?::(\d+))?/;
const ANCHOR_FOLLOW_FORBIDDEN_RE = /^[A-Za-z0-9_/\\]/;
const WIN_DRIVE_LEADING_RE = /^[A-Za-z]:[/\\]/;
const WIN_DRIVE_COLON_RE = /^[A-Za-z]:/;
const SFTP_DRIVE_LEADING_RE = /^\/[A-Za-z]:[/\\]/;
const SFTP_DRIVE_COLON_RE = /^\/[A-Za-z]:/;
const NT_OBJECT_NAMESPACE_RE = /^[/\\]\?\?(?:$|[/\\])/;
const DIGITS_ONLY_RE = /^[0-9]+$/;
const OTHER_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;
const UNSAFE_COLON_SCHEME_RE = /^(?:javascript|vbscript|data|blob|mailto)$/i;
const SITE_HOST_PREFIX_RE =
  /^(?:localhost|\d+(?:\.\d+){3}|www\.[^/\s]+|(?:[a-z\d-]+\.)+(?:com|org|net|io|dev|ai|co|sh|rs|app(?!\/Contents\/)|page|site|cloud|xyz|gg|me|so|edu|gov|eu|uk|de|fr|kr|jp|cn))[/\\]/i;
const DEEP_PATH_RE = /^[^/\\]*[/\\].*[/\\][^/\\]*\.[a-z][a-z\d]+$/;
const HEX_PAIR_RE = /^[0-9A-Fa-f]{2}$/;
const SAFE_URI_SEG_CHAR_RE = /^[A-Za-z0-9._~+\-@!$'(),;=]$/;

const MAX_URL_LENGTH = 2000;

// Linear-time fixed-literal start token matcher (no nested quantifiers, ReDoS-safe).
// Covers http(s)://, file://, mailto:, www., bare localhost:PORT, and bare IPv4:PORT.
const CANDIDATE_START_RE =
  /(?:https?:\/\/|file:\/\/(?:\/|localhost\/|~\/)|mailto:|www\.|localhost:\d{1,5}|\d{1,3}(?:\.\d{1,3}){3}:\d{1,5})/gi;

// Characters that cannot immediately precede a URL start (unless preceded by \n, \r, or \t).
const FORBIDDEN_BEFORE_RE = /[\w/.@-]/;

// Stop scanning at whitespace, control chars, quotes, brackets/delimiters, ellipsis, and CJK / full-width chars.
const STOP_CHAR_RE =
  /[\s\u0000-\u001f\u007f-\u009f<>"'`|\\^{}\u2018\u2019\u201c\u201d\u00ab\u00bb\u2026\u2e80-\u303f\u3040-\u30ff\u3100-\u31ff\u3200-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7ff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{20000}-\u{2fa1f}]/u;

// Trailing sentence punctuation stripped from candidate URLs and file paths.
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

interface ParsedPathAnchor {
  readonly path: string;
  readonly line?: string;
  readonly endLine?: string;
  readonly column?: string;
}

function isDisallowedWindowsUncOrDevicePath(path: string): boolean {
  if (path.length >= 2) {
    const c0 = path.charCodeAt(0);
    const c1 = path.charCodeAt(1);
    const s0 = c0 === 0x2f || c0 === 0x5c;
    const s1 = c1 === 0x2f || c1 === 0x5c;
    if (s0 && s1) return true;
  }
  return NT_OBJECT_NAMESPACE_RE.test(path);
}

function minLineColStart(path: string): number {
  if (WIN_DRIVE_COLON_RE.test(path)) return 3;
  if (SFTP_DRIVE_COLON_RE.test(path)) return 4;
  return 1;
}

function splitPathAnchor(raw: string): ParsedPathAnchor {
  const hashIdx = raw.indexOf("#");
  if (hashIdx > 0) {
    const hash = raw.slice(hashIdx + 1);
    const m = FILE_LINE_HASH_RE.exec(hash);
    if (m) {
      return {
        path: raw.slice(0, hashIdx),
        line: m[1],
        column: m[2],
        endLine: m[3],
      };
    }
  }
  const lineCol = TRAILING_LINE_COL_RE.exec(raw);
  if (lineCol && lineCol.index >= minLineColStart(raw)) {
    return {
      path: raw.slice(0, lineCol.index),
      line: lineCol[1],
      column: lineCol[2],
    };
  }
  return { path: raw };
}

function formatCopyPathWithAnchor(parsed: ParsedPathAnchor): string {
  if (!parsed.line) return parsed.path;
  if (parsed.endLine) return `${parsed.path}:${parsed.line}-${parsed.endLine}`;
  if (parsed.column) return `${parsed.path}:${parsed.line}:${parsed.column}`;
  return `${parsed.path}:${parsed.line}`;
}

function formatFileUriFragment(parsed: ParsedPathAnchor): string {
  if (!parsed.line) return "";
  if (parsed.endLine) return `#L${parsed.line}-L${parsed.endLine}`;
  if (parsed.column) return `#L${parsed.line}:${parsed.column}`;
  return `#L${parsed.line}`;
}

function normalizePathSegments(parts: readonly string[], allowUnderflow = true): string[] | null {
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) {
        out.pop();
      } else if (!allowUnderflow) {
        return null;
      }
      continue;
    }
    out.push(seg);
  }
  return out;
}

function encodeFilePathSegment(seg: string): string {
  let out = "";
  for (let i = 0; i < seg.length; ) {
    const ch = seg[i]!;
    if (ch === "%" && i + 2 < seg.length && HEX_PAIR_RE.test(seg.slice(i + 1, i + 3))) {
      out += seg.slice(i, i + 3);
      i += 3;
      continue;
    }
    const cp = seg.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    const token = len === 1 ? ch : seg.slice(i, i + 2);
    if (len === 1 && SAFE_URI_SEG_CHAR_RE.test(token)) {
      out += token;
    } else {
      out += encodeURIComponent(token);
    }
    i += len;
  }
  return out;
}

function isAllNumericPathSegments(path: string): boolean {
  const segments = path.split(/[/\\]/).filter(Boolean);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (!DIGITS_ONLY_RE.test(seg)) return false;
  }
  return true;
}

/**
 * Mirrors Flutter `terminal_file_path_extractor.dart`'s `hasExplicitFileUriPath` +
 * `parseOsc8FileUri` checks so emitted `file://` URIs are guaranteed to be accepted
 * by `resolveTerminalChatLink`.
 */
const INVALID_FILE_URI_CHAR_RE = /[\s"<>^`{}|\\[\]]/;

export function hasExplicitFileUriPath(raw: string): boolean {
  if (!raw || CONTROL_CHAR_RE.test(raw) || !FILE_HREF_RE.test(raw)) return false;
  if (INVALID_FILE_URI_CHAR_RE.test(raw)) return false;
  const afterScheme = raw.indexOf("://");
  if (afterScheme < 0) return false;
  const rest = raw.slice(afterScheme + 3);
  const slash = rest.indexOf("/");
  if (slash < 0) return false;
  const query = rest.indexOf("?");
  const frag = rest.indexOf("#");
  if (query >= 0 && query < slash) return false;
  if (frag >= 0 && frag < slash) return false;

  const host = rest.slice(0, slash);
  const pathOnly = rest.slice(slash).split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly || !/[^/\s]/.test(pathOnly)) return false;

  const effectivePath = host === "~" ? `~${pathOnly}` : pathOnly;
  let decoded: string;
  try {
    decoded = decodeURIComponent(effectivePath);
  } catch {
    return false;
  }
  if (!decoded || CONTROL_CHAR_RE.test(decoded) || isDisallowedWindowsUncOrDevicePath(decoded)) {
    return false;
  }

  // Verify the URI parses cleanly as RFC 3986 (matching Dart Uri.tryParse)
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "file:") return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * Convert a detected local path (absolute POSIX, `~/...`, Windows `C:\...`, or relative
 * path with optional `:line(:col)` / `#Lline(-Lend)` anchor) into a canonical `file://` URI
 * accepted by Flutter's `terminal_chat_link_router.dart` (`hasExplicitFileUriPath` +
 * `parseOsc8FileUri`).
 *
 * Returns `null` when a relative path has no valid `cwd`, or when the path is malformed/disallowed.
 */
export function toFileUri(rawPath: string, cwd?: string | null): string | null {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath)) return null;

  if (FILE_HREF_RE.test(rawPath)) {
    return hasExplicitFileUriPath(rawPath) ? rawPath : null;
  }

  const stripped = rawPath.startsWith("@") && rawPath.length > 1 ? rawPath.slice(1) : rawPath;
  if (!stripped || CONTROL_CHAR_RE.test(stripped)) return null;
  if (isDisallowedWindowsUncOrDevicePath(stripped)) return null;
  if (OTHER_SCHEME_RE.test(stripped) && !WIN_DRIVE_LEADING_RE.test(stripped)) {
    return null;
  }

  const parsed = splitPathAnchor(stripped);
  const path = parsed.path;
  if (!path || isDisallowedWindowsUncOrDevicePath(path)) return null;
  const fragment = formatFileUriFragment(parsed);

  // 1. Windows drive path (C:\..., C:/..., or canonical SFTP /C:/...)
  if (WIN_DRIVE_LEADING_RE.test(path) || SFTP_DRIVE_LEADING_RE.test(path)) {
    const isSftp = path.startsWith("/");
    const drive = (isSftp ? path[1]! : path[0]!).toUpperCase();
    const rest = path.slice(isSftp ? 4 : 3);
    const segs = normalizePathSegments(rest.split(/[/\\]/), true);
    if (!segs || segs.length === 0) return null;
    const uri = `file:///${drive}:/${segs.map(encodeFilePathSegment).join("/")}${fragment}`;
    return hasExplicitFileUriPath(uri) ? uri : null;
  }

  // 2. Home-relative path (~/..., ~\...)
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    const segs = normalizePathSegments(path.slice(2).split(/[/\\]/), false);
    if (!segs || segs.length === 0) return null;
    const uri = `file://~/${segs.map(encodeFilePathSegment).join("/")}${fragment}`;
    return hasExplicitFileUriPath(uri) ? uri : null;
  }

  // 3. POSIX absolute path (/...)
  if (path.startsWith("/")) {
    const segs = normalizePathSegments(path.split("/"), true);
    if (!segs || segs.length === 0) return null;
    const uri = `file:///${segs.map(encodeFilePathSegment).join("/")}${fragment}`;
    return hasExplicitFileUriPath(uri) ? uri : null;
  }

  // 4. Relative path (./..., ../..., .\..., ..\..., or bare relative) — requires valid cwd
  const trimmedCwd = cwd?.trim() ?? "";
  if (!trimmedCwd || CONTROL_CHAR_RE.test(trimmedCwd) || isDisallowedWindowsUncOrDevicePath(trimmedCwd)) {
    return null;
  }

  const relParts = path.split(/[/\\]/);

  // 4a. Windows drive cwd (C:\repo, C:/repo, /C:/repo)
  if (WIN_DRIVE_LEADING_RE.test(trimmedCwd) || SFTP_DRIVE_LEADING_RE.test(trimmedCwd) || /^\/?[A-Za-z]:$/.test(trimmedCwd)) {
    const isSftp = trimmedCwd.startsWith("/");
    const drive = (isSftp ? trimmedCwd[1]! : trimmedCwd[0]!).toUpperCase();
    const cwdRest = trimmedCwd.slice(isSftp ? 3 : 2);
    const baseParts = cwdRest.split(/[/\\]/);
    const segs = normalizePathSegments([...baseParts, ...relParts], true);
    if (!segs || segs.length === 0) return null;
    const uri = `file:///${drive}:/${segs.map(encodeFilePathSegment).join("/")}${fragment}`;
    return hasExplicitFileUriPath(uri) ? uri : null;
  }

  // 4b. Home-relative cwd (~, ~/repo, ~\repo)
  if (trimmedCwd === "~" || trimmedCwd.startsWith("~/") || trimmedCwd.startsWith("~\\")) {
    const baseParts = trimmedCwd === "~" ? [] : trimmedCwd.slice(2).split(/[/\\]/);
    const segs = normalizePathSegments([...baseParts, ...relParts], false);
    if (!segs || segs.length === 0) return null;
    const uri = `file://~/${segs.map(encodeFilePathSegment).join("/")}${fragment}`;
    return hasExplicitFileUriPath(uri) ? uri : null;
  }

  // 4c. POSIX absolute cwd (/home/dev/repo, /)
  if (trimmedCwd.startsWith("/")) {
    const baseParts = trimmedCwd.split("/");
    const segs = normalizePathSegments([...baseParts, ...relParts], true);
    if (!segs || segs.length === 0) return null;
    const uri = `file:///${segs.map(encodeFilePathSegment).join("/")}${fragment}`;
    return hasExplicitFileUriPath(uri) ? uri : null;
  }

  return null;
}

function decodeMarkdownLocalPath(rawHref: string): string | null {
  if (!rawHref || CONTROL_CHAR_RE.test(rawHref)) return null;
  if (OTHER_SCHEME_RE.test(rawHref) && !WIN_DRIVE_LEADING_RE.test(rawHref)) {
    return null;
  }
  if (isDisallowedWindowsUncOrDevicePath(rawHref)) return null;
  // Reject query-bearing URLs like `/__tunn_file?uri=...`
  if (rawHref.includes("?")) return null;

  let decoded = rawHref;
  if (rawHref.includes("%")) {
    try {
      decoded = decodeURIComponent(rawHref);
    } catch {
      return null;
    }
    if (CONTROL_CHAR_RE.test(decoded) || isDisallowedWindowsUncOrDevicePath(decoded)) {
      return null;
    }
  }
  return decoded;
}

function isMarkdownLocalFileHref(rawHref: string): boolean {
  const decoded = decodeMarkdownLocalPath(rawHref);
  if (!decoded) return false;
  if (isPath(decoded)) return true;

  const parsed = splitPathAnchor(decoded);
  if (!parsed.path || isAllNumericPathSegments(parsed.path)) return false;

  // Explicit home-relative, Windows drive, or ./ ../ paths in Markdown links
  if (WIN_DRIVE_LEADING_RE.test(parsed.path)) {
    return parsed.path.slice(3).split(/[/\\]/).some(Boolean);
  }
  if (parsed.path.startsWith("~/") || parsed.path.startsWith("~\\")) {
    return parsed.path.slice(2).split(/[/\\]/).some(Boolean);
  }
  if (parsed.path.startsWith("./") || parsed.path.startsWith(".\\") || parsed.path.startsWith("../") || parsed.path.startsWith("..\\")) {
    const segs = parsed.path.split(/[/\\]/).filter((s) => s && s !== "." && s !== "..");
    return segs.length > 0;
  }

  // Extensionless POSIX/bare paths in Markdown only qualify when an explicit line anchor is present
  if (parsed.line) {
    if (parsed.path.startsWith("/")) {
      return parsed.path.split("/").filter(Boolean).length >= 2;
    }
    if (!SITE_HOST_PREFIX_RE.test(parsed.path)) {
      return parsed.path.split(/[/\\]/).filter(Boolean).length >= 2;
    }
  }
  return false;
}

export function resolveMarkdownHref(
  rawHref: string,
  embed: boolean,
  cwd?: string | null,
): string | undefined {
  if (!rawHref || CONTROL_CHAR_RE.test(rawHref)) return undefined;
  if (SAFE_EXTERNAL_HREF_RE.test(rawHref)) return rawHref;
  if (!embed) return undefined;

  if (FILE_HREF_RE.test(rawHref)) {
    if (!hasExplicitFileUriPath(rawHref)) return undefined;
    return `/__tunn_file?uri=${encodeURIComponent(rawHref)}`;
  }

  if (!isMarkdownLocalFileHref(rawHref)) return undefined;
  const fileUri = toFileUri(rawHref, cwd);
  if (!fileUri) return undefined;
  return `/__tunn_file?uri=${encodeURIComponent(fileUri)}`;
}

/**
 * Decode a valid `file://...` URI into a clean copyable local path for desktop browsers,
 * converting `#L12` / `#L12:4` / `#L12-L34` line anchors into `:12` / `:12:4` / `:12-34`.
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
  if (CONTROL_CHAR_RE.test(pathText) || isDisallowedWindowsUncOrDevicePath(pathText)) return null;
  if (/^\/[A-Za-z]:\//.test(pathText)) {
    pathText = pathText.slice(1);
  }

  const lineMatch = FILE_LINE_HASH_RE.exec(hash);
  if (lineMatch) {
    const startLine = lineMatch[1]!;
    const col = lineMatch[2];
    const endLine = lineMatch[3];
    if (endLine) return `${pathText}:${startLine}-${endLine}`;
    if (col) return `${pathText}:${startLine}:${col}`;
    return `${pathText}:${startLine}`;
  }
  return pathText;
}

/**
 * Validate a non-URI local file path for desktop click-to-copy,
 * converting `#L12` / `#L12:4` / `#L12-L34` anchors to `:12` / `:12:4` / `:12-34`.
 */
export function parseLocalPathForCopy(rawHref: string): string | null {
  if (!isMarkdownLocalFileHref(rawHref)) return null;
  const decoded = decodeMarkdownLocalPath(rawHref);
  if (!decoded) return null;
  const stripped = decoded.startsWith("@") && decoded.length > 1 ? decoded.slice(1) : decoded;
  if (!stripped || isDisallowedWindowsUncOrDevicePath(stripped)) return null;
  if (OTHER_SCHEME_RE.test(stripped) && !WIN_DRIVE_LEADING_RE.test(stripped)) return null;
  const parsed = splitPathAnchor(stripped);
  return formatCopyPathWithAnchor(parsed);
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

function isPathLeftBoundaryCode(code: number): boolean {
  if (code > 0x7f) return true;
  switch (code) {
    case 0x09: // \t
    case 0x0a: // \n
    case 0x0d: // \r
    case 0x20: // space
    case 0x22: // "
    case 0x27: // '
    case 0x28: // (
    case 0x2c: // ,
    case 0x3a: // :
    case 0x3b: // ;
    case 0x3c: // <
    case 0x3d: // =
    case 0x5b: // [
    case 0x60: // `
    case 0x7b: // {
    case 0x7c: // |
      return true;
    default:
      return false;
  }
}

function isPathLeftBoundaryAt(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1]!;
  if (prev === "n" || prev === "r" || prev === "t") {
    let slashes = 0;
    for (let i = index - 2; i >= 0 && text[i] === "\\"; i--) {
      slashes++;
    }
    if (slashes % 2 === 1) return true;
  }
  return isPathLeftBoundaryCode(text.charCodeAt(index - 1));
}

function isTokenBoundaryCharCode(cu: number): boolean {
  return (
    cu <= 0x20 ||
    cu > 0x7f ||
    cu === 0x22 || // "
    cu === 0x27 || // '
    cu === 0x28 || // (
    cu === 0x29 || // )
    cu === 0x2c || // ,
    cu === 0x3b || // ;
    cu === 0x3c || // <
    cu === 0x3d || // =
    cu === 0x3e || // >
    cu === 0x5b || // [
    cu === 0x5d || // ]
    cu === 0x60 || // `
    cu === 0x7b || // {
    cu === 0x7c || // |
    cu === 0x7d // }
  );
}

// Max prefix length before `:` worth testing against `UNSAFE_COLON_SCHEME_RE`
// (longest unsafe scheme is `"javascript"`, 10 chars).
const MAX_UNSAFE_COLON_SCHEME_LEN = 16;

function isPathStartCode(cu: number): boolean {
  return (
    (cu >= 0x41 && cu <= 0x5a) || // A-Z
    (cu >= 0x61 && cu <= 0x7a) || // a-z
    (cu >= 0x30 && cu <= 0x39) || // 0-9
    cu === 0x2f || // /
    cu === 0x7e || // ~
    cu === 0x2e || // .
    cu === 0x40 || // @
    cu === 0x5f || // _
    cu === 0x2d || // -
    cu === 0x2b // +
  );
}

function isPathBodyCode(cu: number): boolean {
  return (
    (cu >= 0x41 && cu <= 0x5a) || // A-Z
    (cu >= 0x61 && cu <= 0x7a) || // a-z
    (cu >= 0x30 && cu <= 0x39) || // 0-9
    cu === 0x2e || // .
    cu === 0x5f || // _
    cu === 0x7e || // ~
    cu === 0x2b || // +
    cu === 0x2d || // -
    cu === 0x40 || // @
    cu === 0x25 || // %
    cu === 0x24 || // $
    cu === 0x2f || // /
    cu === 0x5c // \
  );
}

function isEscapedControlSeparator(text: string, index: number, limit: number): boolean {
  if (text[index] !== "\\" || index + 1 >= limit) return false;
  const next = text[index + 1]!;
  return next === "n" || next === "r" || next === "t";
}

function validatePlainTextPath(
  withoutAt: string,
  text: string,
  start: number,
  cwd?: string | null,
): { copyPath: string; href: string } | null {
  if (!withoutAt || isDisallowedWindowsUncOrDevicePath(withoutAt)) return null;
  if (OTHER_SCHEME_RE.test(withoutAt) && !WIN_DRIVE_LEADING_RE.test(withoutAt)) {
    return null;
  }

  const parsed = splitPathAnchor(withoutAt);
  const path = parsed.path;
  const hasAnchor = Boolean(parsed.line);

  if (!path || path === "/" || isDisallowedWindowsUncOrDevicePath(path)) return null;
  if (countChar(path, "(") !== countChar(path, ")") || countChar(path, "[") !== countChar(path, "]")) {
    return null;
  }
  if (isAllNumericPathSegments(path)) return null;

  let valid = false;
  if (WIN_DRIVE_LEADING_RE.test(path)) {
    valid = path.slice(3).split(/[/\\]/).some(Boolean);
  } else if (path.startsWith("~/") || path.startsWith("~\\")) {
    valid = path.slice(2).split(/[/\\]/).some(Boolean);
  } else if (path.startsWith("/")) {
    // Reject backslashes in POSIX absolute paths and require >= 2 non-empty segments
    valid = !path.includes("\\") && path.split("/").filter(Boolean).length >= 2;
  } else if (
    path.startsWith("./") ||
    path.startsWith(".\\") ||
    path.startsWith("../") ||
    path.startsWith("..\\")
  ) {
    const nonDotSegs = path.split(/[/\\]/).filter((s) => s && s !== "." && s !== "..");
    valid = nonDotSegs.length > 0;
  } else {
    // Bare multi-segment relative path
    const segs = path.split(/[/\\]/).filter(Boolean);
    if (segs.length < 2) return null;
    if (segs[0]!.includes("@")) return null;
    if (SITE_HOST_PREFIX_RE.test(path)) return null;
    if (start > 0 && text[start - 1] === ":" && DIGITS_ONLY_RE.test(segs[0]!)) return null;

    if (hasAnchor) {
      valid = true;
    } else {
      valid = isPath(path) && (isSure(path) || DEEP_PATH_RE.test(path));
    }
  }

  if (!valid) return null;

  const isRooted =
    WIN_DRIVE_LEADING_RE.test(path) ||
    path.startsWith("~/") ||
    path.startsWith("~\\") ||
    path.startsWith("/");
  const resolvedUri = toFileUri(withoutAt, cwd);
  if (isRooted && !resolvedUri) return null;

  const copyPath = formatCopyPathWithAnchor(parsed);
  const href = resolvedUri ?? withoutAt;
  return { copyPath, href };
}

function scanPlainTextFilePathsInGap(
  text: string,
  gapStart: number,
  gapEnd: number,
  cut: boolean,
  cwd: string | null | undefined,
  out: AddressMatch[],
): void {
  let pos = gapStart;

  // Cached properties of the current contiguous non-boundary token `[tokenStart, tokenEnd)`,
  // keeping disallowed-prefix checks (`<scheme>://`, UNC/device, unsafe colon scheme, SCP
  // `user@host:`) O(1) amortized / O(N) total across arbitrarily long colon-delimited runs.
  let tokenStart = -1;
  let tokenEnd = -1;
  let tokenIsUncOrDevice = false;
  let firstSchemeSepIdx = -1;
  let firstAtIdx = -1;

  while (pos < gapEnd) {
    const startCode = text.charCodeAt(pos);
    if (!isPathStartCode(startCode) || !isPathLeftBoundaryAt(text, pos)) {
      pos++;
      continue;
    }

    if (pos >= tokenEnd) {
      tokenStart = pos;
      while (tokenStart > 0 && !isTokenBoundaryCharCode(text.charCodeAt(tokenStart - 1))) {
        tokenStart--;
      }
      tokenEnd = pos + 1;
      while (tokenEnd < gapEnd && !isTokenBoundaryCharCode(text.charCodeAt(tokenEnd))) {
        tokenEnd++;
      }
      tokenIsUncOrDevice = isDisallowedWindowsUncOrDevicePath(
        text.slice(tokenStart, Math.min(text.length, tokenStart + 4)),
      );
      firstSchemeSepIdx = -1;
      firstAtIdx = -1;
      for (let k = tokenStart; k < tokenEnd; k++) {
        const ch = text.charCodeAt(k);
        if (firstAtIdx === -1 && ch === 0x40 /* @ */) {
          firstAtIdx = k;
        }
        if (
          firstSchemeSepIdx === -1 &&
          ch === 0x3a /* : */ &&
          k + 2 < tokenEnd &&
          text.charCodeAt(k + 1) === 0x2f /* / */ &&
          text.charCodeAt(k + 2) === 0x2f /* / */
        ) {
          firstSchemeSepIdx = k;
        }
        if (firstAtIdx !== -1 && firstSchemeSepIdx !== -1) break;
      }
    }

    let insideDisallowed = false;
    if (pos > tokenStart) {
      if (tokenIsUncOrDevice) {
        insideDisallowed = true;
      } else if (firstSchemeSepIdx !== -1 && firstSchemeSepIdx + 2 < pos) {
        insideDisallowed = true;
      } else if (text.charCodeAt(pos - 1) === 0x3a /* : */) {
        if (firstAtIdx !== -1 && firstAtIdx < pos - 1) {
          insideDisallowed = true;
        } else if (
          pos - 1 - tokenStart <= MAX_UNSAFE_COLON_SCHEME_LEN &&
          UNSAFE_COLON_SCHEME_RE.test(text.slice(tokenStart, pos - 1))
        ) {
          insideDisallowed = true;
        }
      }
    }

    if (insideDisallowed) {
      pos = tokenEnd;
      continue;
    }

    let i = pos;
    const limit = Math.min(gapEnd, pos + MAX_URL_LENGTH + 1);
    const hasAt = text[i] === "@";
    if (hasAt) {
      i++;
      if (i >= limit || !isPathStartCode(text.charCodeAt(i)) || text[i] === "@") {
        pos++;
        continue;
      }
    }

    // Detect explicit prefix forms so we know whether `\` may be a Windows separator
    const isWinDrive =
      i + 2 < limit &&
      ((text.charCodeAt(i) >= 0x41 && text.charCodeAt(i) <= 0x5a) ||
        (text.charCodeAt(i) >= 0x61 && text.charCodeAt(i) <= 0x7a)) &&
      text[i + 1] === ":" &&
      (text[i + 2] === "/" || text[i + 2] === "\\");
    const isHomeBackslash = i + 1 < limit && text[i] === "~" && text[i + 1] === "\\";
    const isRelBackslash =
      (i + 1 < limit && text[i] === "." && text[i + 1] === "\\") ||
      (i + 2 < limit && text[i] === "." && text[i + 1] === "." && text[i + 2] === "\\");
    const allowEscapedNewlineBackslash = isWinDrive || isHomeBackslash || isRelBackslash;

    let sawSeparator = false;
    if (isWinDrive) {
      i += 3;
      sawSeparator = true;
    }

    const openStack: string[] = [];
    while (i < limit) {
      const cu = text.charCodeAt(i);
      if (cu === 0x2f || cu === 0x5c) {
        if (cu === 0x5c && !allowEscapedNewlineBackslash && isEscapedControlSeparator(text, i, limit)) {
          break;
        }
        sawSeparator = true;
        i++;
        continue;
      }
      if (isPathBodyCode(cu)) {
        i++;
        continue;
      }
      if (sawSeparator && cu === 0x28 /* '(' */) {
        openStack.push(")");
        i++;
        continue;
      }
      if (sawSeparator && cu === 0x5b /* '[' */) {
        openStack.push("]");
        i++;
        continue;
      }
      if (cu === 0x29 /* ')' */ || cu === 0x5d /* ']' */) {
        const expected = openStack.length > 0 ? openStack[openStack.length - 1] : null;
        if ((cu === 0x29 && expected === ")") || (cu === 0x5d && expected === "]")) {
          openStack.pop();
          i++;
          continue;
        }
        break;
      }
      break;
    }

    // Optional trailing `#L<line>(-L?<end> | :<col>)` or `:<line>(:<col>)` anchor
    if (sawSeparator && openStack.length === 0 && i + 1 < limit) {
      const anchorChar = text.charCodeAt(i);
      const nextChar = text.charCodeAt(i + 1);
      let anchorMatch: RegExpExecArray | null = null;
      if (anchorChar === 0x23 /* # */ && nextChar === 0x4c /* L */) {
        anchorMatch = PLAIN_HASH_ANCHOR_RE.exec(text.slice(i, Math.min(gapEnd, i + 32)));
      } else if (anchorChar === 0x3a /* : */ && nextChar >= 0x30 && nextChar <= 0x39) {
        anchorMatch = PLAIN_COLON_ANCHOR_RE.exec(text.slice(i, Math.min(gapEnd, i + 32)));
      }
      if (anchorMatch) {
        const afterAnchorIdx = i + anchorMatch[0].length;
        if (
          afterAnchorIdx >= gapEnd ||
          !ANCHOR_FOLLOW_FORBIDDEN_RE.test(text[afterAnchorIdx]!)
        ) {
          i = afterAnchorIdx;
        }
      }
    }

    const scanEnd = i;
    const scanLen = scanEnd - pos;

    // Reject overlong runs and skip them in O(N) total time
    if (scanLen > MAX_URL_LENGTH) {
      let skip = scanEnd;
      while (skip < gapEnd && !isTokenBoundaryCharCode(text.charCodeAt(skip))) {
        skip++;
      }
      pos = Math.max(pos + 1, skip);
      continue;
    }

    // Any valid file path requires a separator and at least 3 chars (e.g. `~/a`, `./a`, `/a/b`).
    if (!sawSeparator || scanLen < 3) {
      pos = Math.max(pos + 1, scanEnd);
      continue;
    }

    const rawBeforeTrim = text.slice(pos, scanEnd);

    if (cut && scanEnd === text.length) {
      pos = scanEnd;
      continue;
    }

    const trimmed = trimCandidate(rawBeforeTrim);
    if (!trimmed) {
      pos = Math.max(pos + 1, scanEnd);
      continue;
    }

    const end = pos + trimmed.length;

    // Reject truncated ellipsis paths (e.g. /home/dev/foo..., (/home/dev/foo…))
    if (
      text.slice(end, end + 3) === "..." ||
      text[end] === "\u2026" ||
      rawBeforeTrim.endsWith("...") ||
      text[scanEnd] === "\u2026"
    ) {
      pos = Math.max(pos + 1, scanEnd);
      continue;
    }

    const afterScan = text.slice(scanEnd, Math.min(gapEnd, scanEnd + 128));
    if (hasTemplatePlaceholder(trimmed, afterScan)) {
      pos = Math.max(pos + 1, scanEnd);
      continue;
    }

    const withoutAt = hasAt ? trimmed.slice(1) : trimmed;
    const validated = validatePlainTextPath(withoutAt, text, pos, cwd);
    if (!validated) {
      pos = Math.max(pos + 1, scanEnd);
      continue;
    }

    out.push({
      start: pos,
      end,
      raw: trimmed,
      href: validated.href,
      kind: "file",
      copyPath: validated.copyPath,
    });
    pos = end;
  }
}

/**
 * Scan arbitrary plain text for safe, clickable links (`http://`, `https://`, `www.`, `mailto:`, `file:///`,
 * bare `localhost:PORT`, bare `IPv4:PORT`, and TUI-aligned file paths including POSIX absolute, `~/...`,
 * Windows `C:\...`, `./...`, `../...`, bare multi-segment file paths, and `@`-prefixed upload/file mentions).
 * Linear-time / ReDoS-safe, CJK-boundary-aware, balanced-bracket-aware, and template-placeholder-resistant.
 */
export function addressesIn(text: string, cut = false, cwd?: string | null): AddressMatch[] {
  if (!text) return [];
  const urlMatches: AddressMatch[] = [];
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
      if (!hasExplicitFileUriPath(trimmed)) continue;
      const copyPath = parseFileUriForCopy(trimmed);
      if (!copyPath) continue;
      urlMatches.push({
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
      urlMatches.push({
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

    urlMatches.push({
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

  // Fast path: skip file-path scan when text has no `/` or `\`
  if (!text.includes("/") && !text.includes("\\")) {
    return urlMatches;
  }

  const results: AddressMatch[] = [];
  let cursor = 0;
  for (const m of urlMatches) {
    if (m.start > cursor) {
      scanPlainTextFilePathsInGap(text, cursor, m.start, cut, cwd, results);
    }
    results.push(m);
    cursor = m.end;
  }
  if (cursor < text.length) {
    scanPlainTextFilePathsInGap(text, cursor, text.length, cut, cwd, results);
  }

  return results;
}

/**
 * Partition `text` into contiguous, non-overlapping plain-text and link segments
 * whose `.raw` values concatenate back to the exact original `text`.
 */
export function tokenizeLinkedText(text: string, cut = false, cwd?: string | null): LinkedSegment[] {
  if (!text) return [];
  const matches = addressesIn(text, cut, cwd);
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
