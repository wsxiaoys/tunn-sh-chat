import { useState } from "react";

export function buildPictureUrl(
  paneId: string,
  entryId: string,
  index: number,
  conversation?: string | null,
  helperId?: string | null,
): string {
  const params = new URLSearchParams();
  if (conversation) params.set("conversation", conversation);
  if (helperId) params.set("helper", helperId);
  const qs = params.toString();
  return `/api/panes/${encodeURIComponent(paneId)}/chat/${encodeURIComponent(entryId)}/${index}${qs ? `?${qs}` : ""}`;
}

function EntryPictureItem({
  src,
  alt,
  embed = false,
}: {
  src: string;
  alt: string;
  embed?: boolean;
}) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return <span className="entry-picture-fallback">Image unavailable</span>;
  }

  const img = (
    <img
      src={src}
      alt={alt}
      className="entry-picture-img"
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );

  if (embed) {
    return <div className="entry-picture-frame">{img}</div>;
  }

  return (
    <a
      href={src}
      target="_blank"
      rel="noopener noreferrer"
      className="entry-picture-frame"
      title="Open full image"
    >
      {img}
    </a>
  );
}

export function EntryPictures({
  paneId,
  conversation,
  helperId,
  entryId,
  count,
  embed = false,
  compact = false,
}: {
  paneId?: string | null;
  conversation?: string | null;
  helperId?: string | null;
  entryId: string;
  count?: number;
  embed?: boolean;
  compact?: boolean;
}) {
  if (!paneId || !count || count <= 0) return null;

  const indices = Array.from({ length: count }, (_, idx) => idx);
  return (
    <div className={`entry-pictures${compact ? " compact" : ""}`}>
      {indices.map((idx) => {
        const src = buildPictureUrl(paneId, entryId, idx, conversation, helperId);
        return (
          <EntryPictureItem
            key={`${idx}:${src}`}
            src={src}
            alt={`Attachment ${idx + 1}`}
            embed={embed}
          />
        );
      })}
    </div>
  );
}
