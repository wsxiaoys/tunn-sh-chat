import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "./copy.ts";
import { CheckIcon } from "./Icons.tsx";
import {
  hasExplicitFileUriPath,
  parseFileUriForCopy,
  parseLocalPathForCopy,
  resolveMarkdownHref,
  toFileUri,
  tokenizeLinkedText,
} from "./linkify.ts";

const LinkCwdContext = createContext<string | null>(null);

export function LinkCwdProvider({
  cwd,
  children,
}: {
  cwd?: string | null;
  children?: React.ReactNode;
}) {
  const normalized = cwd?.trim() || null;
  return <LinkCwdContext.Provider value={normalized}>{children}</LinkCwdContext.Provider>;
}

export function useLinkCwd(): string | null {
  return useContext(LinkCwdContext);
}

export function FileLinkChip({
  copyPath,
  className,
  children,
}: {
  copyPath: string;
  className?: string;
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
      className={`md-file-link${copied ? " copied" : ""}${className ? ` ${className}` : ""}`}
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

export function FilePathLink({
  rawPath,
  cwd: cwdProp,
  embed = false,
  className,
  title,
  children,
}: {
  rawPath: string;
  cwd?: string | null;
  embed?: boolean;
  className?: string;
  title?: string;
  children?: React.ReactNode;
}) {
  const contextCwd = useLinkCwd();
  const cwd = cwdProp !== undefined ? cwdProp : contextCwd;
  const trimmed = rawPath.trim();

  if (trimmed) {
    const fileUri = toFileUri(trimmed, cwd);
    if (embed) {
      if (fileUri && hasExplicitFileUriPath(fileUri)) {
        const safeHref = `/__tunn_file?uri=${encodeURIComponent(fileUri)}`;
        return (
          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className={className ? `file-path-link ${className}` : "file-path-link"}
            title={title ?? trimmed}
          >
            {children}
          </a>
        );
      }
    } else {
      const copyPath =
        (fileUri && hasExplicitFileUriPath(fileUri) ? parseFileUriForCopy(fileUri) : null) ??
        parseLocalPathForCopy(trimmed);
      if (copyPath) {
        return (
          <FileLinkChip copyPath={copyPath} className={className}>
            {children}
          </FileLinkChip>
        );
      }
    }
  }

  return (
    <span className={className} title={title ?? (trimmed || undefined)}>
      {children}
    </span>
  );
}

export const LinkedText = React.memo(function LinkedText({
  text,
  embed = false,
  cut = false,
  cwd: cwdProp,
}: {
  text: string;
  embed?: boolean;
  cut?: boolean;
  cwd?: string | null;
}) {
  const contextCwd = useLinkCwd();
  const cwd = cwdProp !== undefined ? cwdProp : contextCwd;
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
            const fileUri = toFileUri(seg.href, cwd);
            if (fileUri && hasExplicitFileUriPath(fileUri)) {
              const safeHref = `/__tunn_file?uri=${encodeURIComponent(fileUri)}`;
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

        const safeHref = resolveMarkdownHref(seg.href, embed, cwd);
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
