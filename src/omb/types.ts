/** OpenMausBot harness wire types — subset of the verified protocol
 * (packages/phone-protocol/src/wire.ts at milind-soni/OpenMausBot).
 * Only fields MAUS AI consumes are modeled; unknown fields pass through
 * as `raw` JSON. Do not invent fields that the harness does not emit. */

export type BotActivity = "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer";

export interface ModelSelection {
  instanceId: string;
  model: string;
  effort?: string;
  variant?: string;
}

export interface WireTask {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  unread?: boolean;
  activity?: BotActivity;
  busy?: boolean;
  archivedAt?: number;
  pinned?: boolean;
  [k: string]: unknown;
}

export interface WireBot {
  id: string;
  threadId: string;
  name: string;
  title: string;
  description: string;
  soul?: string;
  notifications: boolean;
  color?: string;
  avatarUrl: string | null;
  unread: boolean;
  modelSelection: ModelSelection;
  activity?: BotActivity;
  busy?: boolean;
  approvalMode?: string;
  autoApprove?: boolean;
  voice?: string;
  liveVoice?: string;
  tasks?: WireTask[];
  hidden?: boolean;
  createdAt?: number;
  mainThreadId?: string;
  [k: string]: unknown;
}

export type MessageKind =
  | "text" | "options" | "activity" | "screen" | "connector" | "secret" | "signin"
  | "routine.run" | "goal.run" | "burst" | "digest" | "compaction" | "call" | "widget" | "app";

export interface OptionCardData {
  title: string;
  subtitle: string;
  options: string[];
  requestType?: "permission" | "question";
  answered?: string;
  requestId?: string;
  tool?: string;
  allowKey?: string;
  expired?: boolean;
  stopped?: boolean;
  dismissed?: boolean;
  [k: string]: unknown;
}

export interface WireAttachment {
  kind: "image" | "file" | "audio";
  path: string;
  mime: string;
  name?: string;
  durationMs?: number;
  text?: string;
  [k: string]: unknown;
}

export interface WireMessage {
  id: string;
  role: "bot" | "user";
  kind: MessageKind;
  text?: string;
  card?: OptionCardData;
  tool?: { name?: string; state?: string; spoken?: string; label?: string; error?: string; [k: string]: unknown };
  attachments?: WireAttachment[];
  at: number;
  turnId?: string;
  itemId?: string;
  turnTerminal?: boolean;
  via?: "api" | "call";
  roomId?: string;
  [k: string]: unknown;
}

export interface NotificationLogEntry {
  id?: string;
  kind?: string;
  title?: string;
  body?: string;
  threadId?: string;
  botId?: string;
  at?: number;
  [k: string]: unknown;
}

export type OmbFrame =
  | { kind: "hello"; cursor: string; resumed: boolean }
  | { kind: "bot"; bot: WireBot }
  | { kind: "bot.deleted"; botId: string }
  | { kind: "message"; threadId: string; message: WireMessage }
  | { kind: "message.patch"; threadId: string; message: WireMessage }
  | { kind: "notify"; notification: NotificationLogEntry }
  | { kind: "live.call"; botId: string; threadId: string; call: Record<string, unknown> | null }
  | { kind: "config" } & Record<string, unknown>
  | ({ kind: string } & Record<string, unknown>);

export interface InstancesResponse {
  instances?: Array<{
    instanceId: string;
    name?: string;
    engine?: string;
    models?: Array<{ id: string; label?: string; [k: string]: unknown }>;
    [k: string]: unknown;
  }>;
  [k: string]: unknown;
}
