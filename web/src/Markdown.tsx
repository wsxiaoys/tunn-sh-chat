import { marked, type Token, type Tokens } from "marked";
import React, { useMemo, useState } from "react";
import {
  CautionIcon,
  CheckIcon,
  CopyIcon,
  ImportantIcon,
  InfoIcon,
  LightbulbIcon,
  WarningIcon,
} from "./Icons.tsx";
import { type MarkdownAlertKind, parseBlockquoteAlert } from "./markdown-alerts.ts";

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

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{lang || "code"}</span>
        <button type="button" className="copy-btn" onClick={handleCopy}>
          {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SAFE_EXTERNAL_HREF_RE = /^(?:https?:\/\/|mailto:)/i;
const FILE_HREF_RE = /^file:\/\//i;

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

function renderInline(
  tokens: readonly Token[] | undefined,
  keyPrefix: string,
  embed: boolean,
): React.ReactNode {
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        return t.tokens ? (
          <React.Fragment key={key}>{renderInline(t.tokens, key, embed)}</React.Fragment>
        ) : (
          <React.Fragment key={key}>{t.text}</React.Fragment>
        );
      }
      case "strong":
        return (
          <strong key={key}>{renderInline((token as Tokens.Strong).tokens, key, embed)}</strong>
        );
      case "em":
        return <em key={key}>{renderInline((token as Tokens.Em).tokens, key, embed)}</em>;
      case "del":
        return <del key={key}>{renderInline((token as Tokens.Del).tokens, key, embed)}</del>;
      case "codespan":
        return (
          <code key={key} className="inline-code">
            {(token as Tokens.Codespan).text}
          </code>
        );
      case "br":
        return <br key={key} />;
      case "link": {
        const link = token as Tokens.Link;
        const safeHref = resolveMarkdownHref(link.href, embed);
        return safeHref ? (
          <a key={key} href={safeHref} target="_blank" rel="noopener noreferrer">
            {renderInline(link.tokens, key, embed)}
          </a>
        ) : (
          <span key={key}>{renderInline(link.tokens, key, embed)}</span>
        );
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
): React.ReactNode {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (token.type) {
      case "space":
        return null;
      case "heading": {
        const h = token as Tokens.Heading;
        const children = renderInline(h.tokens, key, embed);
        if (h.depth === 1) return <h1 key={key}>{children}</h1>;
        if (h.depth === 2) return <h2 key={key}>{children}</h2>;
        if (h.depth === 3) return <h3 key={key}>{children}</h3>;
        return <h4 key={key}>{children}</h4>;
      }
      case "paragraph": {
        const p = token as Tokens.Paragraph;
        return <p key={key}>{renderInline(p.tokens, key, embed)}</p>;
      }
      case "code": {
        const c = token as Tokens.Code;
        return <CodeBlock key={key} lang={c.lang ?? ""} text={c.text} />;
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
                  {renderBlocks(alert.tokens, `${key}-alert`, embed)}
                </div>
              )}
            </div>
          );
        }
        return <blockquote key={key}>{renderBlocks(bq.tokens, key, embed)}</blockquote>;
      }
      case "list": {
        const list = token as Tokens.List;
        const Tag = list.ordered ? "ol" : "ul";
        return (
          <Tag
            key={key}
            start={list.ordered && typeof list.start === "number" ? list.start : undefined}
          >
            {list.items.map((item, i) => (
              <li key={`${key}-li-${i}`}>
                {item.tokens ? renderBlocks(item.tokens, `${key}-li-${i}`, embed) : item.text}
              </li>
            ))}
          </Tag>
        );
      }
      case "text": {
        const t = token as Tokens.Text;
        return t.tokens ? (
          <React.Fragment key={key}>{renderInline(t.tokens, key, embed)}</React.Fragment>
        ) : (
          <React.Fragment key={key}>{t.text}</React.Fragment>
        );
      }
      case "table": {
        const tbl = token as Tokens.Table;
        return (
          <div key={key} className="md-table-wrap">
            <table>
              <thead>
                <tr>
                  {tbl.header.map((cell, ci) => (
                    <th key={`${key}-h-${ci}`}>
                      {renderInline(cell.tokens, `${key}-h-${ci}`, embed)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tbl.rows.map((row, ri) => (
                  <tr key={`${key}-r-${ri}`}>
                    {row.map((cell, ci) => (
                      <td key={`${key}-c-${ri}-${ci}`}>
                        {renderInline(cell.tokens, `${key}-c-${ri}-${ci}`, embed)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "hr":
        return <hr key={key} />;
      default:
        return "raw" in token && token.raw.trim() ? <p key={key}>{token.raw}</p> : null;
    }
  });
}

export const Markdown = React.memo(function Markdown({
  text,
  embed = false,
}: {
  text: string;
  embed?: boolean;
}) {
  const tokens = useMemo(() => marked.lexer(text, { gfm: true, breaks: false }), [text]);
  return <div className="md">{renderBlocks(tokens, "md", embed)}</div>;
});
