export type JsonObject = Record<string, any>;

export interface Project { id: string; name: string; root: string }
export interface SessionInfo { sessionId: string; title?: string; cwd: string; updatedAt?: string; _meta?: JsonObject }
export interface Provider { providerId: string; providerName: string; defaultModel: string; configured: boolean }
export interface ProviderConnection {
  id: string; name: string; protocol: 'openai' | 'anthropic'; baseUrl: string; model: string; hasToken: boolean;
  models?: string[];
  keys: { id: string; name: string; hasToken: boolean }[];
}
export interface Message { id: string; role: 'user' | 'assistant' | 'thought'; text: string }
export interface Action {
  id: string; title: string; kind: string; status: string; input?: JsonObject;
  output: string; started: number; ended?: number; childId?: string;
}
export interface Snapshot { id: string; root: string; tree: string; label: string }
export interface Turn { id: string; label: string; snapshot?: Snapshot; endSnapshot?: Snapshot; ended?: number; error?: string }
export interface QueueItem { id: string; text: string; state: 'queued' | 'steering'; messageId?: string }
export interface ChatState {
  messages: Message[]; actions: Action[]; timeline: { kind: 'message' | 'action'; id: string }[];
  queue: QueueItem[]; turns: Turn[]; task?: Snapshot;
  running: boolean; loading: boolean; loaded?: boolean; historySkipped?: number; runId?: string; status?: string; error?: string;
  phase?: 'preparing' | 'waiting' | 'thinking' | 'answering' | 'tools' | 'saving';
  startedAt?: number; lastEventAt?: number;
  plan?: { content: string; status: string; priority?: string }[];
  planText?: string;
  configOptions?: JsonObject[];
  usage?: { used: number; contextLimit: number; accumulatedCost?: number };
}
export interface FileEntry { name: string; path: string; directory: boolean }
export interface FilePreview { path: string; mime: string; text?: string; data: string }
export interface Comment { id: string; sessionId: string; snapshotId: string; path: string; line: number; side: 'left' | 'right'; text: string }
export interface PermissionRequest { id: number | string; method: string; params: JsonObject }
