export type NodeKind = 'template' | 'fn' | 'infer' | 'messages';

export interface MessageBlock {
  role: 'system' | 'user' | 'assistant';
  content: string;
  name?: string;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface SlotDeclaration {
  tier?: string;
  description?: string;
  requiresStructuredOutput?: boolean;
}

export interface NodeBase {
  kind: NodeKind;
  inputs?: Record<string, string>;
  triggerChance?: number;
  skipValue?: unknown;
}

export interface TemplateNode extends NodeBase {
  kind: 'template';
  template: string;
}

export interface FnNode extends NodeBase {
  kind: 'fn';
  code: string;
}

export interface InferNode extends NodeBase {
  kind: 'infer';
  slot?: string;
  mode?: 'text' | 'json';
  systemPrompt?: string;
  prompt?: string;
  messages?: MessageBlock[];
  schema?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  reasoning?: unknown;
  onError?: 'throw' | 'default' | 'mock';
  fallback?: unknown;
  mock?: unknown;
}

export interface MessagesNode extends NodeBase {
  kind: 'messages';
  stable_prefix?: MessageBlock[];
  history?: {
    source?: string;
    maxMessages?: number;
  };
  volatile_suffix?: MessageBlock[];
}

export type DaggerNode = TemplateNode | FnNode | InferNode | MessagesNode;

export interface TrackerDeclaration {
  label?: string;
  initial: unknown;
  phase?: 'pre' | 'post';
  sink: string;
}

export interface ModuleDeclaration {
  namespace?: string;
  trackers?: Record<string, TrackerDeclaration>;
  nodes: Record<string, DaggerNode>;
}

export interface DaggerPreset {
  schemaVersion: 1;
  enabled?: boolean;
  meta?: {
    name?: string;
    description?: string;
    author?: string;
  };
  slots?: Record<string, SlotDeclaration>;
  modules: Record<string, ModuleDeclaration>;
  entry: {
    reply: {
      messages: string;
    };
    trackers?: '*' | string[];
  };
  rawYaml?: string;
}

export interface NodeTrace {
  id: string;
  kind: NodeKind;
  inputs: Record<string, unknown>;
  output: unknown;
  durationMs: number;
  skipped?: boolean;
  error?: string;
}

export interface TurnTrace {
  turnId: string;
  phase: 'phase1' | 'phase2';
  presetName?: string;
  startedAt: number;
  durationMs: number;
  nodes: Record<string, NodeTrace>;
  edges: Array<[string, string]>;
}

export interface SwipeTrackerSnapshot {
  swipeDateKey: string;
  status: 'pending' | 'settled' | 'error';
  values: Record<string, unknown>;
  labels?: Record<string, string>;
  error?: string;
  trace?: TurnTrace;
}

export interface MessageDaggerMetadata {
  schemaVersion: 1;
  bySwipeDate: Record<string, SwipeTrackerSnapshot>;
}

export interface SlotBinding {
  connectionId: string;
  model?: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}
