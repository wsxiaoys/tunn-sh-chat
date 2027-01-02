import type { Token, Tokens } from "marked";

export type MarkdownAlertKind = "note" | "tip" | "important" | "warning" | "caution";

export interface ParsedMarkdownAlert {
  kind: MarkdownAlertKind;
  label: string;
  tokens: Token[];
}

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

const ALERT_LABELS: Record<MarkdownAlertKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

export function parseBlockquoteAlert(tokens: readonly Token[]): ParsedMarkdownAlert | null {
  const first = tokens[0];
  if (!first || first.type !== "paragraph") return null;

  const para = first as Tokens.Paragraph;
  const inlineTokens = para.tokens;
  if (!inlineTokens || inlineTokens.length === 0) return null;

  const lead = inlineTokens[0];
  if (!lead || lead.type !== "text") return null;

  const leadText = lead as Tokens.Text;
  const match = ALERT_MARKER_RE.exec(leadText.text);
  if (!match) return null;

  const kind = match[1]!.toLowerCase() as MarkdownAlertKind;
  const label = ALERT_LABELS[kind];
  const remainder = leadText.text.slice(match[0].length);

  const nextInline: Token[] = [];
  let inlineStart = 1;
  if (remainder.length > 0) {
    nextInline.push({
      ...leadText,
      text: remainder,
      raw: remainder,
    });
  } else if (inlineTokens[1]?.type === "br") {
    inlineStart = 2;
  }
  for (let i = inlineStart; i < inlineTokens.length; i++) {
    nextInline.push(inlineTokens[i]!);
  }

  const bodyTokens: Token[] = [];
  if (nextInline.length > 0) {
    const nextParaText = para.text.replace(ALERT_MARKER_RE, "");
    bodyTokens.push({
      ...para,
      text: nextParaText,
      raw: nextParaText,
      tokens: nextInline,
    });
  }

  let startIdx = 1;
  if (bodyTokens.length === 0) {
    while (startIdx < tokens.length && tokens[startIdx]?.type === "space") {
      startIdx++;
    }
  }
  for (let i = startIdx; i < tokens.length; i++) {
    bodyTokens.push(tokens[i]!);
  }

  return { kind, label, tokens: bodyTokens };
}
