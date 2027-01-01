import type { SlashCommand } from "../../src/types.ts";

export type CommandSign = "/" | "@" | "$";

export interface CommandQueryMatch {
  sign: CommandSign;
  query: string;
  start: number;
}

/**
 * Returns the slash-command filter query when the draft starts with `/`
 * and contains no whitespace yet; otherwise returns null.
 */
export function extractSlashQuery(draft: string): string | null {
  if (!draft.startsWith("/")) return null;
  const rest = draft.slice(1);
  if (/\s/.test(rest)) return null;
  return rest;
}

/**
 * Extracts a command/skill trigger query from the draft:
 * - Leading `/`, `@`, or `$` with no whitespace yet
 * - Inline `@` or `$` token at the end of draft (after whitespace) when commands with that sign exist
 */
export function extractCommandQuery(
  draft: string,
  commands: readonly SlashCommand[],
): CommandQueryMatch | null {
  if (!draft) return null;

  if (draft.startsWith("/")) {
    const rest = draft.slice(1);
    if (!/\s/.test(rest)) {
      return { sign: "/", query: rest, start: 0 };
    }
  }

  const hasAt = commands.some((c) => c.sign === "@");
  const hasDollar = commands.some((c) => c.sign === "$");
  if (!hasAt && !hasDollar) return null;

  const match = /(?:^|\s)([@$])([^\s]*)$/.exec(draft);
  if (!match) return null;
  const sign = match[1] as "@" | "$";
  if (sign === "@" && !hasAt) return null;
  if (sign === "$" && !hasDollar) return null;

  const tokenStart = draft.length - (match[2]!.length + 1);
  const query = match[2]!;
  if (tokenStart > 0) {
    // Allow inline triggers for `@`/`$` skills (either marked `inside` or any `@`/`$` sign command)
    const allowedInline = commands.some((c) => c.sign === sign);
    if (!allowedInline) return null;
  }
  return { sign, query, start: tokenStart };
}

/**
 * Deduplicates and ranks commands for the given query and sign (`/` by default):
 * 1. Exact name match
 * 2. Prefix match on name
 * 3. Substring match on name
 * 4. Substring match on about
 */
export function filterSlashCommands(
  commands: readonly SlashCommand[],
  query: string,
  limit = 12,
  sign: CommandSign = "/",
): SlashCommand[] {
  if (limit <= 0 || commands.length === 0) return [];

  const deduped: SlashCommand[] = [];
  const seen = new Map<string, number>();
  for (const raw of commands) {
    const rawSign: CommandSign = raw.sign ?? "/";
    if (rawSign !== sign) continue;
    let name = raw.name.trim();
    if (sign === "/") {
      name = name.replace(/^\/+/, "");
    } else {
      while (name.startsWith(sign)) name = name.slice(sign.length);
    }
    if (!name) continue;
    const about = (raw.about ?? "").trim();
    const key = name.toLowerCase();
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (!deduped[existing]!.about && about) {
        deduped[existing] = { ...deduped[existing]!, about };
      }
      continue;
    }
    seen.set(key, deduped.length);
    deduped.push({
      name,
      about,
      ...(raw.sign ? { sign: raw.sign } : {}),
      ...(raw.inside ? { inside: true as const } : {}),
    });
  }

  const q = query.trim().toLowerCase();
  if (!q) return deduped.slice(0, limit);

  const exact: SlashCommand[] = [];
  const prefix: SlashCommand[] = [];
  const nameSub: SlashCommand[] = [];
  const aboutSub: SlashCommand[] = [];

  for (const cmd of deduped) {
    const nameLower = cmd.name.toLowerCase();
    if (nameLower === q) {
      exact.push(cmd);
    } else if (nameLower.startsWith(q)) {
      prefix.push(cmd);
    } else if (nameLower.includes(q)) {
      nameSub.push(cmd);
    } else if (cmd.about.toLowerCase().includes(q)) {
      aboutSub.push(cmd);
    }
  }

  return [...exact, ...prefix, ...nameSub, ...aboutSub].slice(0, limit);
}
