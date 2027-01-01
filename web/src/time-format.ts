export function formatRelativeTime(atMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1_000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatFullTimestamp(atMs: number): string {
  if (!Number.isFinite(atMs) || atMs <= 0) return "";
  const date = new Date(atMs);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString();
}
