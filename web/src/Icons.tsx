import type { SVGProps } from "react";

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  size?: number;
}

function Svg({
  size = 14,
  className,
  children,
  ...rest
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className ? `ico ${className}` : "ico"}
      {...rest}
    >
      {children}
    </svg>
  );
}

export function ChevronIcon({
  open = false,
  size = 13,
  className,
  ...rest
}: IconProps & { open?: boolean }) {
  const cls = ["ico-chevron", open ? "open" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <Svg size={size} className={cls} {...rest}>
      <path d="M6 3.75 10.25 8 6 12.25" />
    </Svg>
  );
}

export function ChevronDownIcon({
  open = false,
  size = 12,
  className,
  ...rest
}: IconProps & { open?: boolean }) {
  const cls = ["ico-chevron-down", open ? "open" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <Svg size={size} className={cls} {...rest}>
      <path d="M4 6.25 8 10.25 12 6.25" />
    </Svg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.25 8.5 6.5 11.75 12.75 4.75" />
    </Svg>
  );
}

export function XIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4.25 4.25 11.75 11.75M11.75 4.25 4.25 11.75" />
    </Svg>
  );
}

export function MinusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 8h8" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </Svg>
  );
}

export function SpinnerIcon({ size = 13, className, ...rest }: IconProps) {
  const cls = ["ico-spin", className ?? ""].filter(Boolean).join(" ");
  return (
    <Svg size={size} className={cls} {...rest}>
      <circle cx="8" cy="8" r="5.5" strokeOpacity={0.22} />
      <path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" />
    </Svg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13.25 8a5.25 5.25 0 1 1-5.25-5.25c1.47 0 2.88.58 3.93 1.6L13.25 5.75" />
      <path d="M13.25 2.75v3h-3" />
    </Svg>
  );
}

export function FileIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 2.5h5.25L12.5 5.75V13.5H4V2.5Z" />
      <path d="M9 2.5V6h3.5" />
    </Svg>
  );
}

export function EditIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10.75 2.75 13.25 5.25 5.75 12.75H3.25v-2.5l7.5-7.5Z" />
    </Svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3 3" />
    </Svg>
  );
}

export function TerminalIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 4.75 6.5 8 3 11.25" />
      <path d="M8 11.25h5" />
    </Svg>
  );
}

export function GlobeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.75 8h10.5" />
      <path d="M8 2.5c1.6 1.6 2.25 3.5 2.25 5.5S9.6 11.9 8 13.5C6.4 11.9 5.75 10 5.75 8S6.4 4.1 8 2.5Z" />
    </Svg>
  );
}

export function SubagentIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2.5 9.35 6.15 13 7.5 9.35 8.85 8 12.5 6.65 8.85 3 7.5 6.65 6.15 8 2.5Z" />
    </Svg>
  );
}

export function MonitorIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.25" />
      <circle cx="8" cy="8" r="1.75" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function WorkflowIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.5" y="3" width="4" height="4" rx="1" />
      <rect x="9.5" y="9" width="4" height="4" rx="1" />
      <path d="M6.5 5H9a1.5 1.5 0 0 1 1.5 1.5V9" />
    </Svg>
  );
}

export function ToolIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10.25 2.75a3.25 3.25 0 0 0-3.05 4.35L3.1 11.2a1.2 1.2 0 1 0 1.7 1.7l4.1-4.1a3.25 3.25 0 0 0 4.35-3.05l-1.85 1.85-1.5-.3-.3-1.5 1.85-1.85a3.2 3.2 0 0 0-1.2-1.2Z" />
    </Svg>
  );
}

export function ArrowUpIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 12.75V3.5" />
      <path d="M4.25 7.25 8 3.5l3.75 3.75" />
    </Svg>
  );
}

export function ArrowDownIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 3.25v9.25" />
      <path d="M4.25 8.75 8 12.5l3.75-3.75" />
    </Svg>
  );
}

export function StopIcon({ size = 12, className, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      className={className ? `ico ${className}` : "ico"}
      {...rest}
    >
      <rect x="3.5" y="3.5" width="9" height="9" rx="2" />
    </svg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="2.75" />
      <path d="M8 2v1.25M8 12.75V14M2 8h1.25M12.75 8H14M3.75 3.75l.9.9M11.35 11.35l.9.9M12.25 3.75l-.9.9M4.65 11.35l-.9.9" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12.5 9.8A5.25 5.25 0 0 1 6.2 3.5a5.25 5.25 0 1 0 6.3 6.3Z" />
    </Svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </Svg>
  );
}

export function BackIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12.5 8H3.75" />
      <path d="M7.5 4.25 3.75 8l3.75 3.75" />
    </Svg>
  );
}

export function MenuIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.75 4.5h10.5M2.75 8h10.5M2.75 11.5h10.5" />
    </Svg>
  );
}

export function PanelLeftIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="2" />
      <path d="M6.25 2.75v10.5" />
    </Svg>
  );
}

export function ChecklistIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.75 4.75 4 6l2-2.25" />
      <path d="M8 4.75h5.25" />
      <path d="M2.75 8.5 4 9.75l2-2.25" />
      <path d="M8 8.5h5.25" />
      <path d="M3.25 12.25h2" />
      <path d="M8 12.25h5.25" />
    </Svg>
  );
}

export function CircleIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="4.75" />
    </Svg>
  );
}

export function AlertIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5.25v3.25" />
      <circle cx="8" cy="11" r="0.65" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function PaperclipIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12.25 7.25 6.9 12.6a2.65 2.65 0 0 1-3.75-3.75l6.2-6.2a1.75 1.75 0 0 1 2.48 2.48l-5.85 5.85a.85.85 0 0 1-1.2-1.2l5.15-5.15" />
    </Svg>
  );
}

export function CornerDownRightIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3.5 3.5v4.25a2 2 0 0 0 2 2h7" />
      <path d="m9.75 7 2.75 2.75-2.75 2.75" />
    </Svg>
  );
}

export function InfoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.25v3.5" />
      <circle cx="8" cy="5.1" r="0.65" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function LightbulbIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6 11.75h4" />
      <path d="M6.75 13.75h2.5" />
      <path d="M5.75 9.75c-.9-.75-1.5-1.85-1.5-3.1a3.75 3.75 0 1 1 7.5 0c0 1.25-.6 2.35-1.5 3.1-.45.38-.75.92-.75 1.5v.5h-3v-.5c0-.58-.3-1.12-.75-1.5Z" />
    </Svg>
  );
}

export function ImportantIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 4.25A1.75 1.75 0 0 1 4.75 2.5h6.5A1.75 1.75 0 0 1 13 4.25v5.5a1.75 1.75 0 0 1-1.75 1.75H7.4l-2.9 2.25V11.5h-.25A1.25 1.25 0 0 1 3 10.25v-6Z" />
      <path d="M8 5v2.5" />
      <circle cx="8" cy="9.4" r="0.6" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function WarningIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.15 3.15a1 1 0 0 1 1.7 0l4.6 7.95a1 1 0 0 1-.86 1.5H3.41a1 1 0 0 1-.86-1.5l4.6-7.95Z" />
      <path d="M8 6.25v2.75" />
      <circle cx="8" cy="10.85" r="0.6" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function CautionIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M5.75 2.5h4.5L13.5 5.75v4.5l-3.25 3.25h-4.5L2.5 10.25v-4.5L5.75 2.5Z" />
      <path d="M8 5.25v3.25" />
      <circle cx="8" cy="10.85" r="0.65" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 2.5 2.5 5.5 8 8.5l5.5-3L8 2.5Z" />
      <path d="M2.5 8.5 8 11.5l5.5-3" />
      <path d="M2.5 11.25 8 14.25l5.5-3" />
    </Svg>
  );
}

export function TargetIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <circle cx="8" cy="8" r="2.75" />
      <circle cx="8" cy="8" r="0.65" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function ClockIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 4.75V8l2.25 1.5" />
    </Svg>
  );
}

export function ExternalLinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.5 2.75h3.75V6.5" />
      <path d="M6.75 9.25 13.25 2.75" />
      <path d="M12.25 9v3a1.25 1.25 0 0 1-1.25 1.25H4A1.25 1.25 0 0 1 2.75 12V5A1.25 1.25 0 0 1 4 3.75h3" />
    </Svg>
  );
}

export function SlashCircleIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M4.2 11.8 11.8 4.2" />
    </Svg>
  );
}

export function MessageIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2.75 4.25A1.75 1.75 0 0 1 4.5 2.5h7a1.75 1.75 0 0 1 1.75 1.75v5.5a1.75 1.75 0 0 1-1.75 1.75H7l-3 2.25V11.5h-.25a1 1 0 0 1-1-1v-6.25Z" />
    </Svg>
  );
}

export function ToolCategoryIcon({ name, size = 14, className }: { name: string; size?: number; className?: string }) {
  const n = name.toLowerCase();
  if (/^(?:read|read_file|view|view_file|cat|open)$/.test(n)) {
    return <FileIcon size={size} className={className} />;
  }
  if (/^(?:edit|write|multiedit|patch|apply_patch|notebookedit|edit_file|write_file|write_to_file|replace_file_content)$/.test(n)) {
    return <EditIcon size={size} className={className} />;
  }
  if (/^(?:websearch|webfetch|search_web|fetch|browse|browser)/.test(n)) {
    return <GlobeIcon size={size} className={className} />;
  }
  if (/^(?:grep|glob|find|search|ls|list|list_dir|find_by_name|grep_search)$/.test(n)) {
    return <SearchIcon size={size} className={className} />;
  }
  if (/^(?:bash|shell|exec|command|shell_command|run_command|terminal)$/.test(n)) {
    return <TerminalIcon size={size} className={className} />;
  }
  if (/^(?:agent|task|subagent|spawn_agent|invoke_subagent)$/.test(n)) {
    return <SubagentIcon size={size} className={className} />;
  }
  return <ToolIcon size={size} className={className} />;
}
