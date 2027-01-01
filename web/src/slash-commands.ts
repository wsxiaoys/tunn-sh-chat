import type { SlashCommand } from "../../src/types.ts";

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
 * Deduplicates and ranks slash commands for the given query:
 * 1. Exact name match
 * 2. Prefix match on name
 * 3. Substring match on name
 * 4. Substring match on about
 */
export function filterSlashCommands(
  commands: readonly SlashCommand[],
  query: string,
  limit = 12,
): SlashCommand[] {
  if (limit <= 0 || commands.length === 0) return [];

  const deduped: SlashCommand[] = [];
  const seen = new Map<string, number>();
  for (const raw of commands) {
    const name = raw.name.trim().replace(/^\/+/, "");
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
    deduped.push({ name, about });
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
