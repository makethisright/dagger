/** Lexical identifier: /^[a-zA-Z_][a-zA-Z0-9_]*$/ */
export type Ident = string;

export const IDENT_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Reserved namespaces that user modules MUST NOT claim */
export const RESERVED_NAMESPACES = ['tracker', 'lumi', 'reply'] as const;
export type ReservedNamespace = (typeof RESERVED_NAMESPACES)[number];

export type PortType =
  | 'text'
  | 'messages'
  | 'number'
  | 'boolean'
  | 'json'
  | 'list<text>'
  | 'list<number>'
  | 'list<boolean>'
  | 'list<json>';

export const VALID_PORT_TYPES: ReadonlySet<PortType> = new Set<PortType>([
  'text',
  'messages',
  'number',
  'boolean',
  'json',
  'list<text>',
  'list<number>',
  'list<boolean>',
  'list<json>',
]);

export type TrackerPortType = Exclude<PortType, 'messages'>;

export type PortRef = string;

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
  name?: string;
  partial?: boolean;
  __isChatHistory?: boolean;
  __isWorldInfoEntry?: boolean;
}

export const LUMI_SOURCE_TYPES: Record<string, PortType> = {
  char: 'text',
  user: 'text',
  persona: 'text',
  description: 'text',
  personality: 'text',
  scenario: 'text',
  last_user_message: 'text',
  last_char_message: 'text',
  history: 'messages',
  native_messages: 'messages',
  world_info_text: 'text',
  world_info_items: 'list<json>',
  memories_text: 'text',
  memories_items: 'list<json>',
  generation_type: 'text',
  is_continue: 'boolean',
};

/** `lumi:*` sources that change per turn and should trigger cache-stability lint in `stable_prefix` */
export const DYNAMIC_LUMI_SOURCES: ReadonlySet<string> = new Set([
  'last_user_message',
  'last_char_message',
  'history',
  'native_messages',
  'world_info_text',
  'world_info_items',
  'memories_text',
  'memories_items',
  'generation_type',
  'is_continue',
]);

export interface DaggerPresetDocument {
  schemaVersion: 1;
  enabled: boolean;
  meta?: {
    name?: string;
    description?: string;
    author?: string;
  };
  slots?: Record<Ident, SlotDeclaration>;
  decisionSlots?: Record<Ident, { description?: string }>;
  modules: Record<Ident, DaggerModule>;
  bindings?: {
    overrides?: Record<string, PortRef>;
    resolveShims?: Record<Ident, Ident>;
  };
  entry: {
    reply: {
      messages: PortRef;
      parameters?: PortRef;
      onContinue?: 'passthrough_native' | 'run';
    };
    trackers?: string[] | '*';
  };
  runtime?: {
    barrierTimeoutMs?: number;
    defaultNodeTimeoutMs?: number;
    onStop?: 'manual' | 'extract_if_min_chars';
    onStopMinChars?: number;
  };
}

export interface SlotDeclaration {
  description?: string;
  tier?: 'inherit_chat' | 'fast' | 'structured' | 'smart';
  requiresStructuredOutput?: boolean;
  maxContextTokens?: number;
}

export interface DaggerModule {
  namespace: Ident;
  shim?: boolean;
  version?: string;
  imports?: Record<string, PortType>;
  nodes: Record<Ident, DaggerNode>;
  trackers?: Record<Ident, TrackerDeclaration>;
}

export interface TrackerDeclaration {
  type: TrackerPortType;
  initial: unknown;
  phase: 'pre' | 'post';
  scope?: 'chat' | 'character';
  sink: PortRef;
  label?: string;
}

export type ReasoningConfig =
  | 'off'
  | 'inherit'
  | { source: 'custom'; effort?: 'low' | 'medium' | 'high'; maxTokens?: number };

export type OnErrorPolicy = 'fail' | 'default' | 'mock';

export interface NodeBase {
  cache?: 'turn' | 'none';
  triggerChance?: number;
  skipValue?: unknown;
  onError?: OnErrorPolicy;
  fallback?: unknown;
}

export type DaggerNode =
  | TemplateNode
  | MessagesNode
  | InferenceNode
  | ExprNode
  | MapNode
  | SelectNode
  | MacroNode;

export interface TemplateNode extends NodeBase {
  kind: 'template';
  inputs?: Record<Ident, PortRef>;
  template: string;
  collapseEmptyLines?: boolean;
}

export interface StaticMessageBlock {
  role: 'system' | 'user' | 'assistant';
  content: string;
  name?: string;
}

export interface HistoryBudgetConfig {
  source: PortRef;
  maxTokens?: number;
  reserveTokens?: number;
  chunkDropMessages?: number;
  maxMessages?: number;
}

export interface MessagesNode extends NodeBase {
  kind: 'messages';
  inputs?: Record<Ident, PortRef>;
  stable_prefix?: StaticMessageBlock[];
  allowDynamicPrefix?: boolean;
  budgeted_history?: HistoryBudgetConfig;
  volatile_suffix?: StaticMessageBlock[];
}

export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  enum?: Array<string | number | boolean>;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
  description?: string;
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface InferenceNode extends NodeBase {
  kind: 'inference';
  slot: Ident;
  mode: 'text' | 'structured' | 'decision';
  reasoning?: ReasoningConfig;
  inputs?: Record<Ident, PortRef>;
  systemPrompt?: string;
  prompt?: string;
  messages?: PortRef;
  parameters?: {
    temperature?: number;
    max_tokens?: number;
    top_p?: number;
    stop?: string[];
  };
  timeoutMs?: number;
  schema?: JsonSchemaObject;
  structuredMode?: 'auto' | 'strict' | 'json_object';
  questions?: Record<Ident, { kind: 'choice' | 'score' | 'noul'; prompt: string; choices?: string[] }>;
  mock?: unknown;
}

export interface ExprNode extends NodeBase {
  kind: 'expr';
  inputs?: Record<Ident, PortRef>;
  outputType?: PortType;
  expr?: string;
  outputs?: Record<Ident, { type: PortType; expr: string }>;
}

export interface MapNode extends NodeBase {
  kind: 'map';
  input: PortRef;
  outputType: PortType;
  cases: Record<string, unknown>;
  default: unknown;
}

export interface SelectNode extends NodeBase {
  kind: 'select';
  on: PortRef;
  outputType: PortType;
  cases: Record<string, PortRef>;
  default: PortRef;
}

export interface MacroNode extends NodeBase {
  kind: 'macro';
  template: string;
  commit?: boolean;
}

export interface Diagnostic {
  severity: 'error' | 'warning';
  code: string;
  path: string;
  message: string;
}

export interface MessageDaggerMetadata {
  schemaVersion: 1;
  bySwipeDate: Record<string, SwipeTrackerSnapshot>;
}

export interface SwipeTrackerSnapshot {
  status: 'settled' | 'partial' | 'stopped' | 'error' | 'manual';
  values: Record<string, unknown>;
  preValues?: Record<string, unknown>;
  errors?: Record<string, { message: string; nodeId: string; at: string }>;
  contentHash: string;
  parentRef?: { messageId: string; swipeKey: string };
  updatedAt: string;
}

export interface SlotBinding {
  connectionId: string;
  model?: string;
  maxContextTokens?: number;
}

export interface NodeTraceEntry {
  nodeId: string;
  phase: 1 | 2;
  status: 'ok' | 'cached' | 'skipped_chance' | 'skipped_branch' | 'error' | 'mocked';
  durationMs: number;
  slot?: string;
  model?: string;
  usage?: { promptTokens?: number; completionTokens?: number };
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  error?: string;
}

export interface TurnTrace {
  id: string;
  chatId: string;
  generationId?: string;
  startedAt: string;
  durationMs: number;
  isDryRun: boolean;
  barrierWaitedMs?: number;
  barrierTimeout?: boolean;
  cacheWarnings: string[];
  nodes: NodeTraceEntry[];
  trackerUpdates?: Record<string, unknown>;
}
