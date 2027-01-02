export type PaneStatus = "working" | "blocked" | "error" | "done" | "idle";

export interface AgentInfo {
  id: string;
  name: string;
}

export interface PaneSummary {
  id: string;
  title: string;
  topic?: string;
  app: string;
  workspace: string;
  workspace_label: string;
  cwd: string;
  cwd_label: string;
  active: boolean;
  agent: AgentInfo | null;
  status: PaneStatus;
  status_msg?: string;
  has_transcript: boolean;
}

export type RefusalCode =
  | "no_input"
  | "draft"
  | "command"
  | "conversation"
  | "question"
  | "working"
  | "no_agent"
  | "no_queue"
  | "unclear"
  | "failed";

export interface ApiErrorResponse {
  error: string;
  code?: RefusalCode;
  draft?: string;
  no_enter?: boolean;
}

export interface ToolDetail {
  command?: string;
  path?: string;
  diff?: string;
  args_preview?: string;
  output?: string;
  truncated?: boolean;
  goesOn?: true;
}

export type ChatEntry =
  | {
      type: "user";
      id: string;
      at: number | null;
      text: string;
      files: string[];
      pictures?: number;
    }
  | {
      type: "text";
      id: string;
      at: number | null;
      text: string;
      update?: boolean;
      ends?: boolean;
      hands?: true;
      asks?: true;
      pictures?: number;
    }
  | {
      type: "thinking";
      id: string;
      at: number | null;
      text: string;
    }
  | {
      type: "tool";
      id: string;
      at: number | null;
      name: string;
      summary: string;
      says?: true;
      ok: boolean | null;
      detail: boolean;
      pictures?: number;
      tool_detail?: ToolDetail;
    }
  | {
      type: "files";
      id: string;
      at: number | null;
      changed: string[];
      added?: string[];
      deleted?: string[];
      lines?: Array<{ added: number; removed: number } | null>;
    }
  | {
      type: "note";
      id: string;
      at: number | null;
      text: string;
      failed?: boolean;
      of?: string;
      title?: string;
      ended?: "failed" | "cancelled";
      limit?: { opens: number | null };
      tokens?: { before: number; after: number };
    };

export type ChatTaskState = "runs" | "done" | "failed" | "cancelled" | "lost" | "unknown";
export type ChatTaskKind = "helper" | "command" | "monitor" | "workflow";

export interface ChatTask {
  id: string;
  title: string;
  state: ChatTaskState;
  began: number | null;
  ended: number | null;
  talks?: true;
  step?: string;
  kind?: ChatTaskKind;
  model?: string;
  tokens?: number;
}

export interface ChatPlanStep {
  title: string;
  state: string;
}

export interface ChatPlan {
  steps: ChatPlanStep[];
}

export type ChatGoalState = "active" | "paused" | "blocked" | "limited" | "done" | "unknown";

export interface ChatGoal {
  text: string;
  state: ChatGoalState;
}

export interface ChatPage {
  url: string;
  title: string | null;
  at: number | null;
}

export interface PendingQuestionOption {
  id: string;
  label: string;
  detail: string | null;
  key?: string;
  away?: boolean;
  shows?: boolean;
}

export interface PendingQuestion {
  text: string;
  about: string | null;
  command?: string;
  plan?: boolean;
  prose?: boolean;
  topic?: string;
  place?: string;
  many: boolean;
  write: boolean;
  optional?: boolean;
  sends?: boolean;
  away?: boolean;
  back?: string;
  left?: number;
  ends?: number;
  given?: { options: string[]; text: string | null };
  unreadable?: boolean;
  screen_snippet?: string;
  keys?: readonly string[];
  options: PendingQuestionOption[];
}

export interface ChatRuns {
  model?: { id: string; name: string };
  effort?: string | null;
  context?: { used: number; window: number } | null;
  plans?: boolean;
  recap?: string | null;
}

export interface WritingEvent {
  conversation: string | null;
  after: string | null;
  text: string;
  compacts?: boolean;
}

export interface ChatResponse {
  pane: PaneSummary;
  from: "record" | "none";
  reason?: string;
  conversation: string | null;
  fresh: boolean;
  before: string | null;
  after: string | null;
  entries: ChatEntry[];
  runs?: ChatRuns;
  tasks?: ChatTask[];
  plan?: ChatPlan;
  goal?: ChatGoal;
  worked?: number;
  worked_whole?: boolean;
  worked_bytes?: number;
  pages?: ChatPage[];
  queue?: string[];
  queued_count?: number;
  waits?: boolean;
  clears?: boolean;
  now?: boolean;
  asides?: number;
  reply_to?: string;
  scrolled_up?: boolean;
  beside?: boolean;
  helper?: string;
  task?: ChatTask;
  question: PendingQuestion | null;
  suggestion?: string;
  updated_at: number;
}

export const CHAT_SERVICE_NAME = "tunn-sh-chat" as const;

export interface QuickHealthResponse {
  ok: true;
  service: "tunn-sh-chat";
  pid: number;
  sock_path: string;
}

export interface HealthResponse extends QuickHealthResponse {
  sock_connected: boolean;
  muxer: string;
  node?: string;
  error?: string;
}

export interface HarnessInfo {
  id: string;
  label: string;
}

export interface CreatePaneRequest {
  cwd?: string;
  workspace?: string;
  harness?: string;
  prompt?: string;
}

export interface CreatePaneResponse {
  id: string;
  pane?: PaneSummary;
}

export interface ClosePaneResponse {
  ok: true;
  fallback_id: string;
}

export interface NodeStats {
  cpu: number; // 0..100 integer percent, or -1 when unknown
  mem: number; // 0..100 integer percent, or -1 when unknown
  disk: number; // 0..100 integer percent, or -1 when unknown
}

export interface PanesResponse {
  sock_connected: boolean;
  muxer: string;
  node?: string;
  stats?: NodeStats;
  home?: string;
  harnesses?: HarnessInfo[];
  can_manage_tabs?: boolean;
  panes: PaneSummary[];
  error?: string;
}

export interface SendMessageOptions {
  conversation?: string | null;
  over?: string | boolean;
}

export interface SendMessageRequest extends SendMessageOptions {
  text: string;
}

export interface SendMessageResponse {
  ok: true;
  queued?: boolean;
}

export interface ReadNowRequest {
  conversation?: string;
}

export interface ReadNowResponse {
  ok: true;
  triggered: boolean;
}

export interface ActionRequest {
  keys?: string[];
  text?: string;
  submit?: boolean;
  interrupt?: boolean;
  option_id?: string;
  options?: string[];
  answer_text?: string;
  back?: boolean;
  skip?: boolean;
  screen_key?: string;
  conversation?: string;
}

export interface ActionResponse {
  ok: true;
  shows?: boolean;
}

export interface SlashCommand {
  name: string;
  about: string;
  sign?: "$" | "@";
  inside?: true;
}

export interface CommandsResponse {
  commands: SlashCommand[];
}

export interface ModelChoiceItem {
  id: string;
  name: string;
  efforts: string[];
  usual: string | null;
}

export interface ModelsResponse {
  supported: boolean;
  models: ModelChoiceItem[];
  keeps?: boolean;
}

export interface ModelChangeRequest {
  model?: string;
  effort?: string;
  conversation?: string;
}

export interface ModelChangeResponse {
  ok: true;
  confirmed: boolean;
  runs?: ChatRuns;
}

export interface UploadResponse {
  path: string;
  name: string;
  reference: string;
  size: number;
}
