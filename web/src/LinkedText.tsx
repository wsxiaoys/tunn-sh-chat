import React, { useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "./copy.ts";
import { CheckIcon } from "./Icons.tsx";
import { addressesIn, resolveMarkdownHref } from "./linkify.ts";

export function FileLinkChip({
  copyPath,
  children,
}: {
  copyPath: string;
  children: React.ReactNode;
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

  const handleClick = async () => {
    const ok = await copyText(copyPath);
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

  return (
    <button
      type="button"
      className={`md-file-link${copied ? " copied" : ""}`}
      title={copied ? `Copied ${copyPath}` : `Copy path: ${copyPath}`}
      data-file-path={copyPath}
      onClick={() => void handleClick()}
    >
      <span className="md-file-link-label">{children}</span>
      {copied && (
        <span className="md-file-link-copied" aria-live="polite">
          <CheckIcon size={11} />
          <span>Copied</span>
        </span>
      )}
    </button>
  );
}

export const LinkedText = React.memo(function LinkedText({
  text,
  embed = false,
}: {
  text: string;
  embed?: boolean;
}) {
  const matches = useMemo(() => addressesIn(text), [text]);
  if (matches.length === 0) {
    return <>{text}</>;
  }

  const parts: React.ReactNode[] = [];
  let cursor = 0;

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (m.start > cursor) {
      parts.push(
        <React.Fragment key={`t-${i}`}>{text.slice(cursor, m.start)}</React.Fragment>,
      );
    }

    if (m.kind === "file") {
      if (embed) {
        const safeHref = resolveMarkdownHref(m.href, true);
        if (safeHref) {
          parts.push(
            <a
              key={`f-${i}`}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className="auto-link"
            >
              {m.raw}
            </a>,
          );
        } else {
          parts.push(<React.Fragment key={`f-${i}`}>{m.raw}</React.Fragment>);
        }
      } else if (m.copyPath) {
        parts.push(
          <FileLinkChip key={`f-${i}`} copyPath={m.copyPath}>
            {m.raw}
          </FileLinkChip>,
        );
      } else {
        parts.push(<React.Fragment key={`f-${i}`}>{m.raw}</React.Fragment>);
      }
    } else {
      const safeHref = resolveMarkdownHref(m.href, embed);
      if (safeHref) {
        parts.push(
          <a
            key={`l-${i}`}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="auto-link"
          >
            {m.raw}
          </a>,
        );
      } else {
        parts.push(<React.Fragment key={`p-${i}`}>{m.raw}</React.Fragment>);
      }
    }

    cursor = m.end;
  }

  if (cursor < text.length) {
    parts.push(<React.Fragment key="t-end">{text.slice(cursor)}</React.Fragment>);
  }

  return <>{parts}</>;
});
