// Adapted from ovis-sh/ovis (apps/web/client/chat/fence.ts @ 2e3dde231ba57e1d84ad3ce75d57d1983e3a93e2), MIT License

/** What stands behind the fence of a piece of code: a language, and the name of a file as `title="…"`, by itself, behind the language as in `ts:src/a.ts`, or in its place. */
export function fence(said: string): { language: string; title: string | undefined } {
  const [, first = "", rest = ""] = /^((?!(?:title|filename)=)\S*)?\s*(.*)$/i.exec(said) ?? [], [, before, path = first] = /^([\w+#-]+):(?![\\/])(.*[.\\/].*)$/.exec(first) ?? [];
  const file = /^[^{]*[.\\/][^{]*/.exec(path)?.[0], named = /(?:^|\s)(?:title|filename)=(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(rest), beside = /[={}]/.test(rest) ? "" : rest;
  const title = named ? named[1] ?? named[2] ?? named[3]! : file ? `${file} ${beside}` : beside;
  return { language: (before ?? (file ? file.replace(/(?::\d+)+$/, "").split(/[.\\/]/).at(-1)! : first.split(/[{,:]/)[0]!)).toLowerCase(), title: title.trim() || undefined };
}
