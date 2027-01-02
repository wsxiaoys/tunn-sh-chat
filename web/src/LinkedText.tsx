import React, { useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "./copy.ts";
import { CheckIcon } from "./Icons.tsx";
import { resolveMarkdownHref, tokenizeLinkedText } from "./linkify.ts";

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
  cut = false,
}: {
  text: string;
  embed?: boolean;
  cut?: boolean;
}) {
  const segments = useMemo(() => tokenizeLinkedText(text, cut), [text, cut]);
  if (segments.length === 0) {
    return <>{text}</>;
  }
  if (segments.length === 1 && segments[0]!.kind === "text") {
    return <>{text}</>;
  }

  return (
    <>
      {segments.map((seg, i) => {
        if (seg.kind === "text") {
          return <React.Fragment key={`t-${i}`}>{seg.raw}</React.Fragment>;
        }

        if (seg.kind === "file") {
          if (embed) {
            const safeHref = resolveMarkdownHref(seg.href, true);
            if (safeHref) {
              return (
                <a
                  key={`f-${i}`}
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="auto-link"
                >
                  {seg.raw}
                </a>
              );
            }
            return <React.Fragment key={`f-${i}`}>{seg.raw}</React.Fragment>;
          }
          if (seg.copyPath) {
            return (
              <FileLinkChip key={`f-${i}`} copyPath={seg.copyPath}>
                {seg.raw}
              </FileLinkChip>
            );
          }
          return <React.Fragment key={`f-${i}`}>{seg.raw}</React.Fragment>;
        }

        const safeHref = resolveMarkdownHref(seg.href, embed);
        if (safeHref) {
          return (
            <a
              key={`l-${i}`}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className="auto-link"
            >
              {seg.raw}
            </a>
          );
        }
        return <React.Fragment key={`p-${i}`}>{seg.raw}</React.Fragment>;
      })}
    </>
  );
});
