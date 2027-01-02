import type { Token, Tokens } from "marked";
import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "./copy.ts";
import {
  CautionIcon,
  CheckIcon,
  CopyIcon,
  ImportantIcon,
  InfoIcon,
  LightbulbIcon,
  WarningIcon,
} from "./Icons.tsx";
import { FileLinkChip, LinkedText, useLinkCwd } from "./LinkedText.tsx";
import { parseFileUriForCopy, parseLocalPathForCopy, resolveMarkdownHref, toFileUri } from "./linkify.ts";
import { type MarkdownAlertKind, parseBlockquoteAlert } from "./markdown-alerts.ts";
import { fence } from "./ovis/fence.ts";
import { Grows } from "./ovis/left-open.ts";
import { tokensOf } from "./ovis/lexer.ts";

export { parseFileUriForCopy, resolveMarkdownHref, toFileUri };

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  bull: "\u2022",
  middot: "\u00b7",
  sdot: "\u22c5",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  lArr: "\u21d0",
  rArr: "\u21d2",
  uArr: "\u21d1",
  dArr: "\u21d3",
  hArr: "\u21d4",
  crarr: "\u21b5",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  deg: "\u00b0",
  plusmn: "\u00b1",
  times: "\u00d7",
  divide: "\u00f7",
  minus: "\u2212",
  ne: "\u2260",
  le: "\u2264",
  ge: "\u2265",
  asymp: "\u2248",
  equiv: "\u2261",
  infin: "\u221e",
  sect: "\u00a7",
  para: "\u00b6",
  dagger: "\u2020",
  Dagger: "\u2021",
  prime: "\u2032",
  Prime: "\u2033",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  shy: "\u00ad",
  zwj: "\u200d",
  zwnj: "\u200c",
  euro: "\u20ac",
  pound: "\u00a3",
  yen: "\u00a5",
  cent: "\u00a2",
  frac12: "\u00bd",
  frac14: "\u00bc",
  frac34: "\u00be",
  sup1: "\u00b9",
  sup2: "\u00b2",
  sup3: "\u00b3",
  micro: "\u00b5",
  alpha: "\u03b1",
  beta: "\u03b2",
  gamma: "\u03b3",
  delta: "\u03b4",
  pi: "\u03c0",
  sigma: "\u03c3",
  omega: "\u03c9",
  Delta: "\u0394",
  Omega: "\u03a9",
};

const HTML_ENTITY_RE = /&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g;
let cachedEntityDecoder: HTMLTextAreaElement | null = null;

function decodeNamedEntityInBrowser(entity: string): string {
  if (typeof document === "undefined") return entity;
  if (!cachedEntityDecoder) {
    cachedEntityDecoder = document.createElement("textarea");
  }
  cachedEntityDecoder.innerHTML = entity;
  return cachedEntityDecoder.value;
}

/**
 * Safely decode HTML character references in Markdown text tokens into plain text
 * without ever injecting HTML via dangerouslySetInnerHTML.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes("&")) return text;
  return text.replace(HTML_ENTITY_RE, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    if (named !== undefined) {
      const mapped = NAMED_HTML_ENTITIES[named];
      if (mapped !== undefined) return mapped;
      return decodeNamedEntityInBrowser(match);
    }
    return match;
  });
}

function AlertKindIcon({ kind }: { kind: MarkdownAlertKind }) {
  switch (kind) {
    case "note":
      return <InfoIcon size={14} className="md-alert-icon" />;
    case "tip":
      return <LightbulbIcon size={14} className="md-alert-icon" />;
    case "important":
      return <ImportantIcon size={14} className="md-alert-icon" />;
    case "warning":
      return <WarningIcon size={14} className="md-alert-icon" />;
    case "caution":
      return <CautionIcon size={14} className="md-alert-icon" />;
  }
}

function CodeBlock({
  lang,
  text,
  embed = false,
  cwd,
}: {
  lang: string;
  text: string;
  embed?: boolean;
  cwd?: string | null;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyText(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1600);
  };

  const { language, title } = fence(lang);
  const heading =
    language && title ? `${language} · ${title}` : title || language || "code";

  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{heading}</span>
        <button
          type="button"
          className={`copy-btn${copied ? " copied" : ""}`}
          onClick={() => void handleCopy()}
        >
          {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>
          <LinkedText text={text} embed={embed} cwd={cwd} />
        </code>
      </pre>
    </div>
  );
}

const BARE_AUTOLINK_SCHEME_RE = /^(?:https?:\/\/|www\.|mailto:|file:\/\/)/i;

function renderInline(
  tokens: readonly Token[] | undefined,
  keyPrefix: string,
  embed: boolean,
  cwd: string | null,
  insideLink = false,
): React.ReactNode {
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case "checkbox":
        return null;
      case "text": {
        const t = token as Tokens.Text;
        if (t.tokens) {
          return (
            <React.Fragment key={key}>
              {renderInline(t.tokens, key, embed, cwd, insideLink)}
            </React.Fragment>
          );
        }
        const decoded = decodeHtmlEntities(t.text);
        return (
          <React.Fragment key={key}>
            {insideLink ? decoded : <LinkedText text={decoded} embed={embed} cwd={cwd} />}
          </React.Fragment>
        );
      }
      case "strong":
        return (
          <strong key={key}>
            {renderInline((token as Tokens.Strong).tokens, key, embed, cwd, insideLink)}
          </strong>
        );
      case "em":
        return (
          <em key={key}>
            {renderInline((token as Tokens.Em).tokens, key, embed, cwd, insideLink)}
          </em>
        );
      case "del":
        return (
          <del key={key}>
            {renderInline((token as Tokens.Del).tokens, key, embed, cwd, insideLink)}
          </del>
        );
      case "codespan":
        return (
          <code key={key} className="inline-code">
            {insideLink ? (
              (token as Tokens.Codespan).text
            ) : (
              <LinkedText text={(token as Tokens.Codespan).text} embed={embed} cwd={cwd} />
            )}
          </code>
        );
      case "br":
        return <br key={key} />;
      case "link": {
        const link = token as Tokens.Link;
        if (insideLink) {
          return (
            <React.Fragment key={key}>
              {renderInline(link.tokens, key, embed, cwd, true)}
            </React.Fragment>
          );
        }
        const isBareGfmAutolink =
          link.raw === link.text && BARE_AUTOLINK_SCHEME_RE.test(link.raw);
        if (isBareGfmAutolink) {
          const nextToken = tokens[idx + 1];
          const nextRaw =
            nextToken && nextToken.type === "text" ? (nextToken as Tokens.Text).raw : "";
          if (nextRaw.startsWith("...") || nextRaw.startsWith("\u2026")) {
            return <React.Fragment key={key}>{link.raw}</React.Fragment>;
          }
          return <LinkedText key={key} text={link.raw} embed={embed} cwd={cwd} />;
        }
        const safeHref = resolveMarkdownHref(link.href, embed, cwd);
        if (safeHref) {
          return (
            <a key={key} href={safeHref} target="_blank" rel="noopener noreferrer">
              {renderInline(link.tokens, key, embed, cwd, true)}
            </a>
          );
        }
        if (!embed) {
          const copyPath = parseFileUriForCopy(link.href) ?? parseLocalPathForCopy(link.href);
          if (copyPath) {
            return (
              <FileLinkChip key={key} copyPath={copyPath}>
                {renderInline(link.tokens, key, embed, cwd, true)}
              </FileLinkChip>
            );
          }
        }
        return <span key={key}>{renderInline(link.tokens, key, embed, cwd, true)}</span>;
      }
      case "escape":
        return <React.Fragment key={key}>{(token as Tokens.Escape).text}</React.Fragment>;
      default:
        return <React.Fragment key={key}>{"raw" in token ? token.raw : ""}</React.Fragment>;
    }
  });
}

function renderBlocks(
  tokens: readonly Token[],
  keyPrefix: string,
  embed: boolean,
  cwd: string | null,
): React.ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case "space":
      case "def":
      case "checkbox":
        return null;
      case "heading": {
        const h = token as Tokens.Heading;
        const children = renderInline(h.tokens, key, embed, cwd);
        if (h.depth === 1) return <h1 key={key}>{children}</h1>;
        if (h.depth === 2) return <h2 key={key}>{children}</h2>;
        if (h.depth === 3) return <h3 key={key}>{children}</h3>;
        return <h4 key={key}>{children}</h4>;
      }
      case "paragraph": {
        const p = token as Tokens.Paragraph;
        return <p key={key}>{renderInline(p.tokens, key, embed, cwd)}</p>;
      }
      case "code": {
        const c = token as Tokens.Code;
        return <CodeBlock key={key} lang={c.lang ?? ""} text={c.text} embed={embed} cwd={cwd} />;
      }
      case "blockquote": {
        const bq = token as Tokens.Blockquote;
        const alert = parseBlockquoteAlert(bq.tokens);
        if (alert) {
          return (
            <div key={key} className={`md-alert md-alert-${alert.kind}`} role="note">
              <div className="md-alert-title">
                <AlertKindIcon kind={alert.kind} />
                <span>{alert.label}</span>
              </div>
              {alert.tokens.length > 0 && (
                <div className="md-alert-body">
                  {renderBlocks(alert.tokens, `${key}-alert`, embed, cwd)}
                </div>
              )}
            </div>
          );
        }
        return <blockquote key={key}>{renderBlocks(bq.tokens, key, embed, cwd)}</blockquote>;
      }
      case "list": {
        const list = token as Tokens.List;
        const Tag = list.ordered ? "ol" : "ul";
        return (
          <Tag
            key={key}
            start={list.ordered && typeof list.start === "number" ? list.start : undefined}
          >
            {list.items.map((item, i) => {
              const itemKey = `${key}-li-${i}`;
              const content = item.tokens ? (
                renderBlocks(item.tokens, itemKey, embed, cwd)
              ) : (
                <LinkedText text={decodeHtmlEntities(item.text)} embed={embed} cwd={cwd} />
              );
              if (item.task) {
                return (
                  <li key={itemKey} className="md-task-item">
                    <input
                      type="checkbox"
                      className="md-task-checkbox"
                      checked={Boolean(item.checked)}
                      disabled
                      readOnly
                    />
                    <div className="md-task-content">{content}</div>
                  </li>
                );
              }
              return <li key={itemKey}>{content}</li>;
            })}
          </Tag>
        );
      }
      case "text": {
        const t = token as Tokens.Text;
        return t.tokens ? (
          <React.Fragment key={key}>{renderInline(t.tokens, key, embed, cwd)}</React.Fragment>
        ) : (
          <React.Fragment key={key}>
            <LinkedText text={decodeHtmlEntities(t.text)} embed={embed} cwd={cwd} />
          </React.Fragment>
        );
      }
      case "table": {
        const tbl = token as Tokens.Table;
        const alignOf = (
          cellAlign: "left" | "center" | "right" | null | undefined,
          colIdx: number,
        ): "left" | "center" | "right" | undefined => {
          const raw = cellAlign ?? tbl.align?.[colIdx] ?? null;
          return raw === "left" || raw === "center" || raw === "right" ? raw : undefined;
        };
        return (
          <div key={key} className="md-table-wrap">
            <table>
              <thead>
                <tr>
                  {tbl.header.map((cell, ci) => {
                    const align = alignOf(cell.align, ci);
                    return (
                      <th
                        key={`${key}-h-${ci}`}
                        style={align ? { textAlign: align } : undefined}
                      >
                        {renderInline(cell.tokens, `${key}-h-${ci}`, embed, cwd)}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {tbl.rows.map((row, ri) => (
                  <tr key={`${key}-r-${ri}`}>
                    {row.map((cell, ci) => {
                      const align = alignOf(cell.align, ci);
                      return (
                        <td
                          key={`${key}-c-${ri}-${ci}`}
                          style={align ? { textAlign: align } : undefined}
                        >
                          {renderInline(cell.tokens, `${key}-c-${ri}-${ci}`, embed, cwd)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "hr":
        return <hr key={key} />;
      case "unread":
        return (
          <p key={key} style={{ whiteSpace: "pre-wrap" }}>
            {token.raw.trimEnd()}
          </p>
        );
      default:
        return "raw" in token && token.raw.trim() ? <p key={key}>{token.raw}</p> : null;
    }
  });
}

export const Markdown = React.memo(function Markdown({
  text,
  embed = false,
  streaming,
  cwd: cwdProp,
}: {
  text: string;
  embed?: boolean;
  streaming?: boolean;
  cwd?: string | null;
}) {
  const grows = useContext(Grows);
  const contextCwd = useLinkCwd();
  const cwd = cwdProp !== undefined ? cwdProp : contextCwd;
  const isGrowing = streaming ?? grows;
  const tokens = useMemo(() => tokensOf(text, isGrowing), [text, isGrowing]);
  return <div className="md">{renderBlocks(tokens, "md", embed, cwd)}</div>;
});
