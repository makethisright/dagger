# Dagger — Architecture & Specification (v1 Target Shape + MVP Cut)

> **Status:** Spec checkpoint finalized after two rounds of adversarial red-team review (Gemini + Claude Opus 5.5) verified against Lumiverse source (`prolix-oc/Lumiverse`).
> **Strategy:** Preserve the full `schemaVersion: 1` target shape so persistent data contracts (`preset.metadata.dagger`, `message.metadata.dagger`) never need breaking migrations, while cutting implementation scope cleanly via the §9 MVP Acceptance Criteria.

---

## 1. Overview & Design Philosophy

**Dagger** is a Lumiverse (**Spindle**) extension (`spindle.json.identifier = "dagger"`) providing a declarative **DAG-based prompt assembler and multi-stage turn orchestrator**.

### Core Principles
1. **Single Canonical Format (No Dual Source/Compiled-IR Split):**
   - A Dagger preset is **one human- and LLM-readable canonical document** (`schemaVersion: 1`, authored in YAML 1.2 or JSON, stored directly under `preset.metadata.dagger`).
   - Validation, strict type-checking, cycle detection, reachability pruning, and execution planning run **in-memory on load/save** (`<5 ms` for typical 5–50 node graphs). There is no offline compilation artifact to go stale.
   - Future compiled/native backends (e.g., WASI/Rust) sit cleanly behind this exact same canonical schema.
2. **Power-User Transparency & Intentional Multi-Call Latency:**
   - Primary user is a power user deliberately running multi-stage pipelines (e.g., random voice councils, cheap post-history drafts, anti-slop polishers, and out-of-band trackers).
   - Runtime UX prioritizes **visibility and control**: live `"Evaluating derivation: ns:node..."` status, per-turn **Trace Inspector**, swipe memoization, cancellation, and an **editable tracker footer**.
3. **Cache-Friendly Post-History Dynamic Generation:**
   - Flagship topology: keep **system prompt + chat history** prefix cache-hot, generate **post-history** steering/voices/drafts via cheap/fast models (Qwen-class / cheap Chinese models), and finish with a **flagship compiler** or **fast anti-slop polisher** on the chat's active connection.
   - **Probabilistic Triggering (`triggerChance`):** Nodes (such as an internal council of Zero Parades voices) can carry a `triggerChance` (`0..1`) so voices chime in organically at random without burning tokens when inactive.
4. **Zero Chat-History Pollution for Trackers:**
   - Per-message trackers live out-of-band in `message.metadata.dagger` keyed by Lumiverse's `swipe_dates[i]` timestamp, rendered in `message_footer` — never injected into `message.content` or chat history unless a DAG node explicitly reads them.

---

## 2. Canonical Schema (`preset.metadata.dagger`, `schemaVersion: 1`)

Stored under `preset.metadata.dagger` (matches `spindle.json.identifier = "dagger"`), preserved verbatim by Lumiverse's portable preset export/import, and accessible over REST via `GET/PUT /api/v1/presets/:id` (note: `PUT` requires `expected_cache_revision` for optimistic concurrency).

**Parser requirement:** Always parse YAML with **YAML 1.2 Core Schema** (never YAML 1.1) so unquoted strings like `off`, `on`, `yes`, `no` are never silently coerced into booleans.

### 2.1 Complete TypeScript Discriminated Union

```ts
/** Lexical identifier: /^[a-zA-Z_][a-zA-Z0-9_]*$/ */
export type Ident = string;

/** Reserved namespaces that user modules MUST NOT claim */
export const RESERVED_NAMESPACES = ['tracker', 'lumi', 'reply'] as const;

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

/**
 * Uniform PortRef grammar (strictly ':' and '.' delimited):
 * - Local node primary port:         "nodeId"
 * - Local node named port:           "nodeId.port"
 * - Foreign module primary port:     "ns:nodeId"
 * - Foreign module named port:       "ns:nodeId.port"
 * - Local tracker:                   "tracker:name.prev" | "tracker:name.settled"
 * - Foreign tracker:                 "tracker:ns:name.prev" | "tracker:ns:name.settled"
 * - Terminal reply (Phase 2 only):   "reply.text"
 * - Lumiverse host shim:             "lumi:<source>"
 */
export type PortRef = string;

export interface DaggerPresetDocument {
  schemaVersion: 1;
  enabled: boolean;
  meta?: {
    name?: string;
    description?: string;
    author?: string;
  };

  /**
   * Semantic inference capability slots referenced by `inference` nodes.
   * Machine-local connectionIds are NEVER stored here; they live in user-local
   * settings (`spindle.userStorage`) and fall back to the chat's active connection.
   */
  slots?: Record<Ident, SlotDeclaration>;

  /**
   * Separate connection universe for `spindle.decisions.evaluate` (v1.1).
   * Decision connections are OpenRouter/TypeSafe-only and cannot fall back to chat connections.
   */
  decisionSlots?: Record<Ident, { description?: string }>;

  /** Self-contained vendored modules inside this preset (key = unique module ID). */
  modules: Record<Ident, DaggerModule>;

  /** Preset-level wiring overrides and shim conflict tie-breakers (v1.1 target shape). */
  bindings?: {
    /** Fully qualified target -> fully qualified source PortRef */
    overrides?: Record<string, PortRef>;
    /** Disambiguate absent namespace claimed by multiple shims: namespace -> moduleId */
    resolveShims?: Record<Ident, Ident>;
  };

  /** Top-level execution roots (defines static reachability). */
  entry: {
    reply: {
      /** Must resolve to type `messages` */
      messages: PortRef;
      /** Optional `json` port merged into generation parameters */
      parameters?: PortRef;
      /** Behavior when generationType === 'continue' (default: 'passthrough_native') */
      onContinue?: 'passthrough_native' | 'run';
    };
    /** Active tracker FQNs ("ns:tracker"), or '*' for all declared trackers */
    trackers?: string[] | '*';
  };

  runtime?: {
    barrierTimeoutMs?: number;      // Default 6000 ms
    defaultNodeTimeoutMs?: number;  // Default 30000 ms
    onStop?: 'manual' | 'extract_if_min_chars'; // Default 'manual'
    onStopMinChars?: number;
  };
}

export interface SlotDeclaration {
  description?: string;
  tier?: 'inherit_chat' | 'fast' | 'structured' | 'smart';
  requiresStructuredOutput?: boolean;
  /** Optional default context limit for budgeting prompts aimed at this slot */
  maxContextTokens?: number;
}

export interface DaggerModule {
  namespace: Ident;           // Must not be in RESERVED_NAMESPACES
  shim?: boolean;             // true = "I am not the original" virtual provider (v1.1)
  version?: string;
  /** Declared foreign port type expectations (used to validate shims): "ns:node.port" -> PortType */
  imports?: Record<string, PortType>;
  nodes: Record<Ident, DaggerNode>;
  trackers?: Record<Ident, TrackerDeclaration>;
}

export interface TrackerDeclaration {
  type: Exclude<PortType, 'messages'>;
  initial: unknown;           // Must validate against `type`
  phase: 'pre' | 'post';      // Strictly phase-owned; never both in one turn
  scope?: 'chat' | 'character'; // Default 'chat' ('character' deferred to v1.1)
  /** Single authoritative PortRef computing this turn's settled value */
  sink: PortRef;
  label?: string;             // Optional friendly display label in message footer
}

export type ReasoningConfig =
  | 'off'
  | 'inherit'
  | { source: 'custom'; effort?: 'low' | 'medium' | 'high'; maxTokens?: number };

export type OnErrorPolicy = 'fail' | 'default' | 'mock';

export interface NodeBase {
  /** Cross-swipe memoization policy (intra-turn calls are ALWAYS deduplicated) */
  cache?: 'turn' | 'none';
  /**
   * Optional probabilistic trigger in [0, 1]. If a turn-seeded roll >= triggerChance,
   * the node is skipped cleanly (no LLM call) and emits `skipValue` (default "" for text).
   */
  triggerChance?: number;
  skipValue?: unknown;
  onError?: OnErrorPolicy;    // Default 'fail' for reply ancestors, 'default' for optional nodes
  fallback?: unknown;         // Used when onError === 'default'
}

export type DaggerNode =
  | TemplateNode
  | MessagesNode
  | InferenceNode
  | ExprNode
  | MapNode
  | SelectNode
  | MacroNode;

/** Primary port: `text` (type: 'text') */
export interface TemplateNode extends NodeBase {
  kind: 'template';
  inputs?: Record<Ident, PortRef>;
  template: string;
  /** Collapse 3+ consecutive newlines left by empty sections (default: true) */
  collapseEmptyLines?: boolean;
}

export interface StaticMessageBlock {
  role: 'system' | 'user' | 'assistant';
  content: string;            // Interpolates declared `inputs` only
  name?: string;
}

export interface HistoryBudgetConfig {
  /** Must resolve to type `messages` (typically `lumi:history`) */
  source: PortRef;
  /** Max tokens for this history slice (for auxiliary slots without a preset maxContext) */
  maxTokens?: number;
  /** Tokens reserved for model response + safety margin when using preset max_context_length */
  reserveTokens?: number;
  /**
   * Hysteresis chunk size (in messages) dropped when clipping so the history prefix
   * stays cache-stable across multiple turns instead of shifting every single turn.
   */
  chunkDropMessages?: number; // Default 6
  /** Hard cap on recent messages (optional; disables prefix cache stability when active) */
  maxMessages?: number;
}

/** Primary port: `messages` (type: 'messages') */
export interface MessagesNode extends NodeBase {
  kind: 'messages';
  inputs?: Record<Ident, PortRef>;
  /** Static cache-stable system/persona/card prefix */
  stable_prefix?: StaticMessageBlock[];
  /** Suppress cache-stability lint warnings for intentional multi-mode cached prefixes */
  allowDynamicPrefix?: boolean;
  /** Budgeted chat history */
  budgeted_history?: HistoryBudgetConfig;
  /** Post-history dynamic directives, voices, trackers, drafts */
  volatile_suffix?: StaticMessageBlock[];
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  enum?: Array<string | number | boolean>;
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  description?: string;
}

/**
 * Outputs:
 * - mode === 'text':       primary port `text` (type: 'text')
 * - mode === 'structured': named ports matching top-level `schema.properties` + `raw` ('json')
 * - mode === 'decision':   named ports matching `questions` keys (v1.1)
 */
export interface InferenceNode extends NodeBase {
  kind: 'inference';
  slot: Ident;                // References `slots[slot]` (or `decisionSlots` for decision)
  mode: 'text' | 'structured' | 'decision';
  reasoning?: ReasoningConfig; // Default 'off' (mandatory 'off' for Anthropic structured)
  inputs?: Record<Ident, PortRef>;
  /** Provide EITHER `prompt` (with optional `systemPrompt`) OR `messages` (PortRef of type 'messages') */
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
  /** Required when mode === 'structured' */
  schema?: JsonSchemaObject;
  /** Structured output transport mode (default 'auto': provider native -> json_object fallback) */
  structuredMode?: 'auto' | 'strict' | 'json_object';
  /** Required when mode === 'decision' (v1.1) */
  questions?: Record<Ident, { kind: 'choice' | 'score' | 'noul'; prompt: string; choices?: string[] }>;
  /** Used on dryRun (when cache misses) or when onError === 'mock' */
  mock?: unknown;
}

/**
 * Primary port: `value` (type: `outputType`) when `expr` is used, OR named ports when `outputs` is used.
 */
export interface ExprNode extends NodeBase {
  kind: 'expr';
  inputs?: Record<Ident, PortRef>;
  outputType?: PortType;
  expr?: string;
  outputs?: Record<Ident, { type: PortType; expr: string }>;
}

/** Primary port: `value` (type: `outputType`) */
export interface MapNode extends NodeBase {
  kind: 'map';
  input: PortRef;             // Scalar: text | number | boolean
  outputType: PortType;
  cases: Record<string, unknown>; // Keys compared as strings
  default: unknown;
}

/** Primary port: `value` (type: `outputType`) — lazily evaluates ONLY the chosen branch */
export interface SelectNode extends NodeBase {
  kind: 'select';
  on: PortRef;                // Strictly a PortRef (scalar: text | number | boolean)
  outputType: PortType;
  cases: Record<string, PortRef>;
  default: PortRef;           // Required for strict type safety
}

/** Primary port: `text` (type: 'text') — explicit Lumiverse macro expansion node */
export interface MacroNode extends NodeBase {
  kind: 'macro';
  template: string;           // Raw Lumiverse macro string, e.g. "{{getvar::hp}}"
  commit?: boolean;           // Default false (never commits during dryRun)
}
```

### 2.2 Valid Reference Example (Strictly Passes Its Own Validator)

```yaml
schemaVersion: 1
enabled: true
meta:
  name: "Post-History Draft + Anti-Slop Polish"
  description: "Cache-hot prefix/history, fast Qwen beats + draft in Phase 1, chat connection polishes final reply, post-turn HP tracker."

slots:
  beats:
    tier: fast
    requiresStructuredOutput: true
  drafter:
    tier: fast
    maxContextTokens: 24000
  extractor:
    tier: structured
    requiresStructuredOutput: true

modules:
  core:
    namespace: core
    trackers:
      scene_mode:
        type: text
        initial: "exploration"
        phase: pre
        sink: "beats.mode"
      hp:
        type: number
        initial: 100
        phase: post
        sink: "hp_calc"

    nodes:
      beats:
        kind: inference
        slot: beats
        mode: structured
        reasoning: "off"
        cache: turn
        onError: mock
        inputs:
          last_user: lumi:last_user_message
          prev_mode: tracker:core:scene_mode.prev
          prev_hp: tracker:core:hp.prev
        prompt: |
          Current mode: {{prev_mode}}, Player HP: {{prev_hp}}.
          User action: {{last_user}}
          Return JSON with mode ("exploration" | "social" | "combat") and 3 terse beat bullets.
        schema:
          type: object
          additionalProperties: false
          required: [mode, notes]
          properties:
            mode: { type: string, enum: [exploration, social, combat] }
            notes: { type: string }
        mock: { mode: "exploration", notes: "[dry-run beats]" }

      mode_directive:
        kind: map
        input: tracker:core:scene_mode.settled
        outputType: text
        cases:
          combat: "Tactical, punchy pacing. Track positioning and injuries tightly."
          social: "Subtext-heavy dialogue. Focus on expressions and motive."
        default: "Atmospheric exploration pacing."

      draft_prompt:
        kind: messages
        inputs:
          description: lumi:description
          persona: lumi:persona
          beats: beats.notes
          directive: mode_directive
        stable_prefix:
          - role: system
            content: "{{description}}\n\n{{persona}}"
        budgeted_history:
          source: lumi:history
          reserveTokens: 1500
          chunkDropMessages: 6
        volatile_suffix:
          - role: system
            content: "Beats:\n{{beats}}\nStyle: {{directive}}"

      raw_draft:
        kind: inference
        slot: drafter
        mode: text
        reasoning: "off"
        cache: none
        messages: draft_prompt
        mock: "[dry-run draft]"

      polish_prompt:
        kind: messages
        inputs:
          char: lumi:char
          draft: raw_draft
        stable_prefix:
          - role: system
            content: |
              Rewrite the provided draft into crisp, natural prose for {{char}}.
              Eliminate clichés and filler while preserving every plot beat.
        budgeted_history:
          source: lumi:history
          reserveTokens: 1500
          chunkDropMessages: 6
        volatile_suffix:
          - role: system
            content: "Draft to polish (rewrite directly as {{char}}'s next response):\n\n{{draft}}"

      hp_extract:
        kind: inference
        slot: extractor
        mode: structured
        reasoning: "off"
        inputs:
          reply: reply.text
          prev_hp: tracker:core:hp.prev
        prompt: |
          Previous HP: {{prev_hp}}.
          Return the integer HP delta for this turn (negative for damage, 0 if unchanged):
          {{reply}}
        schema:
          type: object
          additionalProperties: false
          required: [delta]
          properties:
            delta: { type: integer }
        mock: { delta: 0 }

      hp_calc:
        kind: expr
        outputType: number
        inputs:
          prev: tracker:core:hp.prev
          delta: hp_extract.delta
        expr: "clamp(prev + delta, 0, 100)"

entry:
  reply:
    messages: core:polish_prompt
  trackers: "*"
```

---

## 3. Grammar, Strict Typing, Templates & Expressions

### 3.1 Strict Typed Ports & Implicit Primary Port
- **Port types:** `text | messages | number | boolean | json | list<text> | list<number> | list<boolean> | list<json>`.
- **JSON Schema → PortType mapping (for `inference(mode: 'structured')`):**
  - `string` → `text`
  - `number` | `integer` → `number`
  - `boolean` → `boolean`
  - `object` → `json`
  - `array` with `items.type` in `{string, number|integer, boolean, object}` → `list<text | number | boolean | json>` (untyped arrays → `list<json>`).
- **Implicit primary port rule:** Omitting `.port` is legal **only** when the node has a single primary output (`template.text`, `macro.text`, `messages.messages`, `inference(text).text`, `expr(single).value`, `map.value`, `select.value`) **and** its type matches the consumer's expected type.
- **No silent `""` fallback on mistyped connections:** Type mismatches and unknown ports are hard validation errors.

### 3.2 Template Interpolation Rules (Secure & Predictable)
- **Explicit inputs only:** `{{key}}` inside `template`, `messages`, or `inference.prompt` looks up `key` **strictly** in that node's `inputs` map (never undeclared inline `{{lumi:*}}` refs). Unknown `{{key}}` is a validation error. Escape literal double braces with `\{{` if needed.
- **Explicit scalar stringification:** Templates accept `text`, `number` (formatted via `String(n)`), and `boolean` (`"true" | "false"`). Passing `messages`, `json`, or `list<T>` directly into `{{key}}` is a validation error (use `join(list, "\n")` or an `expr` node to format explicitly).
- **Zero re-expansion (anti-macro-injection):** Interpolated values are inserted verbatim in a single pass and are **never** re-scanned for `{{...}}` or passed back through `spindle.macros.resolve`. An LLM draft containing `{{user}}` or `{{setvar::...}}` stays inert text.

### 3.3 Safe Pure Expression Evaluator (Zero `eval`, Zero `dynamic_code_execution`)
Deterministic, non-Turing-complete tree-walking AST evaluator (max AST depth 32, max 1,000 steps per eval):
- **Operators:** `+`, `-`, `*`, `/`, `%`, `==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`, `cond ? a : b`, `a ?? b`.
- **Edge-case semantics:**
  - Division/modulo by `0` or non-finite result (`NaN`/`Infinity`) throws a node runtime error (handled by `onError`).
  - Out-of-bounds array index or missing JSON property evaluates to `undefined` (usable with `??` default; returning `undefined` from a typed port fails runtime boundary validation).
  - `empty(x)`: `true` iff `x === undefined || x === null || x === '' || (Array.isArray(x) && x.length === 0) || (plainObject && keys.length === 0)`. Crucially, **`empty(0)` and `empty(false)` are `false`!**
  - `contains(list, x)` / `remove(list, x)`: structural equality via canonical JSON comparison for objects, strict equality for primitives.
  - `merge(a, b)`: shallow object merge returning a new object.
  - `rand(salt?)`: deterministic float in `[0, 1)` seeded via SHA-256/FNV-1a of `(turnSeed, nodeId, salt)` — identical across intra-turn references, re-seeded on `cache: 'none'` swipes, deterministic in test fixtures.
- **Built-in pure functions:**
  - Math: `clamp(x, min, max)`, `min(...)`, `max(...)`, `round(x)`, `floor(x)`, `ceil(x)`, `abs(x)`
  - Collections: `contains(list, x)`, `append(list, x)`, `remove(list, x)`, `unique(list)`, `len(x)`, `join(list, sep)`, `slice(list, start, end?)`, `keys(obj)`, `merge(a, b)`
  - Strings & conversion: `str(x)`, `trim(s)`, `lower(s)`, `upper(s)`, `empty(x)`, `replace(s, from, to)`
  - Randomness: `rand(salt?)`, `chance(p, salt?)` (equivalent to `rand(salt) < p`)
- **Runtime port boundary check:** Because property access into `json` cannot be statically typed, every `expr` output is runtime-checked against its declared `PortType` before downstream delivery.

### 3.4 Virtual `lumi:*` Shim Sources (Strictly Single-Typed)
| PortRef | PortType | Host Backing |
|---|---|---|
| `lumi:char`, `lumi:user`, `lumi:persona`, `lumi:description`, `lumi:personality`, `lumi:scenario`, `lumi:last_user_message`, `lumi:last_char_message` | `text` | `spindle.macros.resolve('{{...}}', { chatId, characterId, commit: false })` (memoized per turn + `parentContentHash`) |
| `lumi:history` | `messages` | Interceptor input messages filtered by `__isChatHistory === true` (inherits Lumiverse's native prompt-regex, reasoning stripping, attachments, and group formatting!) |
| `lumi:native_messages` | `messages` | Full unmodified interceptor input `messages` array |
| `lumi:world_info_text` | `text` | Joined content of `context.activatedWorldInfo` |
| `lumi:world_info_items` | `list<json>` | Structured `context.activatedWorldInfo` array |
| `lumi:memories_text` | `text` | Joined `spindle.chats.getMemories(chatId)` |
| `lumi:memories_items` | `list<json>` | Raw `spindle.chats.getMemories(chatId)` |
| `lumi:generation_type` | `text` | `context.generationType` |
| `lumi:is_continue` | `boolean` | `context.generationType === 'continue'` |

Arbitrary Lumiverse macro expressions use `kind: 'macro'` (`template: "{{...}}"`) instead of overloading `PortRef`.

---

## 4. Namespaces, Compatibility Shims & Storage Boundaries

- **Single runtime source of truth:** `preset.metadata.dagger` ONLY. Presets are self-contained and portable.
- **User-local slot bindings (`spindle.userStorage`):** `settings/slot-bindings.json` maps slot/tier names → `{ connectionId, model?, maxContextTokens? }`, falling back to the chat's active connection. Machine-local IDs never enter `preset.metadata.dagger`.
- **Shared module catalog (`spindle.userStorage`, v1.1):** Authoring catalog only; importing into a preset **vendors (copies)** into `preset.metadata.dagger.modules[id]`.
- **Namespace & `shim: true` resolution (schema-ready, shim resolution v1.1):**
  1. Non-shim module (`shim !== true`) wins; two non-shim modules sharing a namespace fail validation.
  2. If real module is absent and one `shim: true` provides it, it fulfills `ns:*` and is validated against every consumer's `imports` expectations.
  3. Multiple shims for an absent namespace use `bindings.resolveShims[ns]` or fail validation with a clear fix hint.

---

## 5. Tracker Semantics & `swipe_dates`-Keyed Storage

### 5.1 Phase-Owned Trackers & Single Authoritative Sinks
- Every tracker has `phase: 'pre' | 'post'` and a single `sink: PortRef`.
- `tracker:<ns>:<name>.prev` is Phase 0 (readable everywhere).
- `tracker:<ns>:<name>.settled` is readable in Phase 1 **iff `phase === 'pre'`**; readable in Phase 2 for both `'pre'` and `'post'`.
- **Reachability roots:**
  - Phase 1 roots = `entry.reply.{messages, parameters}` ∪ active `phase: 'pre'` tracker sinks.
  - Phase 2 roots = active `phase: 'post'` tracker sinks.

### 5.2 Out-of-Band Persistence Keyed by `swipe_dates[i]` (No Fragile Index Shifting!)
Verified in Lumiverse (`chats.service.ts:3154-3155`, `worker-host.ts:3883`): `message.swipe_dates` is `number[]` (unix epoch seconds) spliced in lockstep with `message.swipes` on delete.
- Key snapshots under `message.metadata.dagger.bySwipeDate[String(swipeDate)]` (falling back to `"idx:" + swipeId` only if `swipe_dates[swipeId]` is absent):
  ```ts
  export interface MessageDaggerMetadata {
    schemaVersion: 1;
    bySwipeDate: Record<string, SwipeTrackerSnapshot>;
  }
  export interface SwipeTrackerSnapshot {
    status: 'settled' | 'partial' | 'stopped' | 'error' | 'manual';
    values: Record<string, unknown>; // "ns:tracker" -> value
    preValues?: Record<string, unknown>; // Phase 1 settled values preserved for re-run / stop
    errors?: Record<string, { message: string; nodeId: string; at: string }>;
    contentHash: string;             // hash of swipe text -> detects stale snapshots after manual edits
    parentRef?: { messageId: string; swipeKey: string }; // Anchors "Re-run trackers" faithfully
    updatedAt: string;
  }
  ```
- **Why this wins:** Deleting swipe `0` shifts `swipes[]` and `swipe_dates[]` together — snapshots remain 100% aligned even if Dagger was disabled or restarting during deletion!
- **Per-message write mutex:** Serialize all `spindle.chat.updateMessage` RMWs per `(chatId, messageId)` (always preserving sibling keys in `msg.metadata`) and ignore Dagger's own metadata-only `MESSAGE_EDITED` events.
- **Stale detection & recovery:** On render, if `hash(activeSwipeText) !== snapshot.contentHash`, badge the tracker footer as **"Stale (edited)"** alongside click-to-edit inline values and a **"Re-run trackers"** button (anchored to `snapshot.parentRef`!).

### 5.3 `.prev` Ancestor Traversal
- Starting strictly before the target message (inferred in Phase 1 from chat tail + `generationType`; anchored via `parentRef` in Phase 2 / `continue` / re-run), walk backward skipping `extra.hidden === true` and messages without Dagger snapshots.
- Merge newest valid snapshot (`settled | partial | manual`) per tracker key, falling back to each tracker's `initial` value.

---

## 6. Spindle Runtime Execution, Concurrency & Caching

### 6.1 Exact Lumiverse Integration Contracts (Source-Verified)
1. **Interceptor Registration:**
   ```ts
   spindle.registerInterceptor(handler, {
     priority: 100,
     required: true,
     match: {
       presetField: { path: ['enabled'], oneOf: [true] },
       generationTypes: ['normal', 'regenerate', 'swipe', 'continue'],
     },
   })
   ```
   - Excludes `impersonate` and `quiet` automatically.
   - **Never** use `match: { isDryRun: false }` (host bug at `interceptor-pipeline.ts:66`). Instead check `const isDryRun = Boolean(context.dryRun ?? context.isDryRun)` inside the handler (`generate.service.ts:1047`).
   - Read preset spec directly from `context.presetMetadata` (free, already cloned by host).
   - Note: Native `breakdown` entries are *appended* (`[...breakdown, ...injected]`, `generate.service.ts:543-561`); Dagger presets should keep Loom prompt blocks empty/minimal so Prompt Breakdown cleanly reflects Dagger's blocks.
2. **Phase 1 ↔ Phase 2 Correlation via `GENERATION_STARTED` + Phase 1 Run Record:**
   - Subscribe to `GENERATION_STARTED` (`generate.service.ts:1980-1994`) which provides `{ generationId, chatId, targetMessageId, targetSwipeId, characterId, characterName }`.
   - When Phase 1 completes in `registerInterceptor`, stash a **Phase 1 Run Record** (`{ chatId, parentRef, presetDoc, preTrackerValues, nodeOutputs, trace, createdAt }`) associated with the active `GENERATION_STARTED` record (by `chatId` / active `generationId`).
   - On `GENERATION_ENDED`:
     - Ignore if `payload.error` is set, if `payload.generationType === 'impersonate'`, or if no Dagger Phase 1 Run Record matches `(chatId, generationId)`.
     - **Reuse Phase 1 outputs directly** from the Run Record — Phase 2 **never re-executes** Phase 1 nodes (especially `cache: 'none'` drafts).
     - Even if a preset only has `phase: 'pre'` trackers (zero `phase: 'post'` trackers), still persist `preTrackerValues` into `bySwipeDate[swipeKey]`!
   - On `GENERATION_STOPPED` (`{ generationId, chatId, content }`):
     - Correlate target `(messageId, swipeId)` via the `GENERATION_STARTED` record.
     - Preserve settled `phase: 'pre'` tracker values alongside inherited `post` `.prev` values with `status: 'stopped'` and a one-click **"Extract trackers"** footer button (default `onStop: 'manual'`).
3. **Terminal Streaming `reply` Boundary (Verified):**
   - `applyPromptCaching()` runs *after* `registerInterceptor` (`generate.service.ts:2831-2841`).
   - Note that Lumiverse's `promptPostProcessing` (`generate.service.ts:1216-1222`) and Anthropic's leading-system-message hoisting (`anthropic.ts:860-900`) run post-interceptor.
   - Neither `spindleContext.connectionId` nor `parameters.model` retargets `runGeneration()` (`generate.service.ts:2881-2886`, `openai-compatible.ts:469-494`). Fixed-final-stage pipelines work out of the box; dynamic per-mode `reply` retargeting would require a ~20-line upstream Lumiverse PR adding `InterceptorResultDTO.connectionId`.

### 6.2 Concurrency: Barrier, Cancellation, Dedup & Failure Policy
- **Intra-Turn Deduplication (always on):** Every node invocation within a single turn shares one in-flight `Promise` in a per-turn `evalMap`, even when `cache: 'none'` — guaranteeing two consumers of `raw_draft` receive the exact same draft from a single LLM call.
- **Cross-Swipe Phase 1 Memoization (`cache: 'turn' | 'none'`):**
  - Bounded LRU cache (256 entries) keyed by:
    `(chatId, presetHash, parentMessageId, parentSwipeKey, parentContentHash, slotConnectionId, slotModel, nodeId, sha256(resolvedInputs))`
  - Default `'turn'` for `template`, `expr`, `map`, `select`, `macro`, `inference(structured)`; default `'none'` for `inference(text)`.
- **Phase 2 → Turn N+1 Turn Barrier:**
  - Keyed by `(chatId, messageId, swipeKey)`. Also tracks an "ending" grace window between `GENERATION_STARTED` and `GENERATION_ENDED` so rapid turns wait cleanly.
  - Awaits in-flight Phase 2 for Turn N+1's parent up to `barrierTimeoutMs` (6 s), **raced against `context.signal`** so Stop is instant. On timeout, proceeds with prior `.prev` + warning badge.
- **Cancelable Phase 2 (`AbortController`):**
  - Keyed by `(chatId, messageId, swipeKey)`.
  - Aborts **only** on deletion of that swipe (`MESSAGE_SWIPED` `action === 'deleted'`), `MESSAGE_DELETED` (target or parent), or a new generation targeting the same `(messageId, swipeKey)` — **not** on mere swipe navigation!
- **Phase 1 Error Policy:**
  - `onError: 'fail'` (default for `reply` ancestors): aborts sibling Phase 1 branches via a turn-scoped `AbortController` and surfaces a clear error toast + trace entry.
  - `onError: 'default'` / `'mock'`: returns `fallback` / `mock` (type-checked!) and records a warning in the trace without killing the turn.
  - Transient HTTP 429/5xx on auxiliary nodes performs 1 short backoff retry (respecting `signal` and node `timeoutMs`).

### 6.3 Inference Dispatch & Provider-Normalized Structured Output
- Always use **`spindle.generate.raw`** + **`spindle.connections.get(connectionId)`** (passing explicit `provider` and `model` from the connection profile). Never use undocumented `quietTracked` / `resolveDispatch`, and never use `quiet` (which merges RP preset temperature/stop sequences).
- **Provider adapter (keyed on `connection.provider`):**
  - **OpenAI / OpenAI-compat / OpenRouter / NanoGPT:** recursively normalize schema (`additionalProperties: false`, all properties required) for `response_format: { type: 'json_schema', json_schema: { name, schema, strict: true } }`. Under `structuredMode: 'auto'`, if the endpoint rejects `json_schema` (common on cheap Qwen/OpenRouter routes), automatically retry once with `response_format: { type: 'json_object' }` + schema instructions injected into the prompt + JSON extraction/repair.
  - **Google Gemini:** `parameters: { responseMimeType: 'application/json', responseJsonSchema: schema }` (with `responseSchema` fallback).
  - **Anthropic:** forced `tool_choice: { type: 'tool', name: 'dagger_output' }` with mandatory `reasoning: { source: 'off' }`; **extract parsed object from `result.tool_calls[0].args`** (never `JSON.parse(result.content)`, which is `""`!).
- **Zero-`eval` Schema Validator:** Hand-rolled recursive JSON Schema validator (~100 LOC, zero `new Function` — avoiding Ajv/Zod which trip Lumiverse's `dynamic_code_execution` static install scanner!).

### 6.4 History Budgeting & Hysteresis Truncation
- Count tokens via `spindle.tokens.countMessages(..., { model: resolvedTargetModel })` (explicit `{ model }`, never `modelSource: 'main'`), using binary search / cached per-message counts to avoid O(N) IPC roundtrips.
- Resolve budget from `budgeted_history.maxTokens` (or `slot.maxContextTokens`, or `preset.parameters.max_context_length - preset.parameters.max_tokens - reserveTokens`).
- When history exceeds the budget, drop `chunkDropMessages` (default `6`) oldest messages at once so the history prefix stays cache-hot across the next several turns!

### 6.5 Per-Turn Execution Trace
- Ring buffer (last 10 turns per chat, payload previews truncated to 4 KB per port to cap memory) recording per node: `nodeId`, `phase`, `status` (`ok | cached | skipped_chance | skipped_branch | error | mocked`), `durationMs`, `slot`, `model`, `usage`, truncated `inputs`/`outputs`, `error`, `barrierWaitedMs`, `cacheWarnings`.

---

## 7. Frontend UI & External / LLM Surfaces

No visual node canvas in v1. Lean, high-leverage UI:
1. **Preset Editor Tab (`ctx.ui.presetEditor.extension`):**
   - Enable toggle (`preset.metadata.dagger.enabled`).
   - Validated **YAML / JSON textarea editor** with structured diagnostics list & cache-lint warnings underneath.
   - **Slot → Connection mapper** (dropdowns saving to user-local `spindle.userStorage`).
   - One-click **Export (YAML/JSON)** and **Import** buttons.
2. **Chat Overlays:**
   - **Live Status Bar** (`chat_composer_above`): `"Evaluating derivation: zp:shadowplay (3/5)..."` + spinner.
   - **Tracker Footer** (`message_footer`, filtered to assistant messages, virtualizer-safe): displays settled/partial/stopped/stale tracker pills, click-to-edit inline values, **"Re-run / Extract trackers"** button.
3. **Trace Inspector Drawer Tab (`ctx.ui.registerDrawerTab` — free tier, no `ui_panels` permission needed):**
   - Inspects the last 10 turns' execution traces (timings, cache hits, skipped voice rolls, token usage, inputs/outputs, errors).
4. **Reference CLI (`packages/cli`):**
   - `dagger validate <file>` (validates YAML/JSON with the exact `packages/core` engine + prints diagnostics) and `dagger dry-run <file>` (runs graph with `mock` values + deterministic RNG seed to verify wiring and preview assembled messages).

---

## 8. Repository Layout & Spindle Manifest

```text
dagger/
├── spindle.json                 # identifier: "dagger", requested_capabilities: []
├── package.json                 # Bun workspace root
├── docs/
│   └── SPEC.md                  # This specification
├── examples/
│   └── threadbare-zp-council.yaml  # Reference preset: Threadbare-inspired + Zero Parades voice council (triggerChance!)
├── packages/
│   ├── core/                    # Pure TS (zero Spindle/Node fs deps): YAML 1.2 parser, validator,
│   │                            # recursive JSON Schema validator, AST expr evaluator, lazy DAG executor
│   ├── plugin/                  # Spindle backend (src/backend.ts) + lean frontend (src/frontend.ts)
│   └── cli/                     # CLI: `dagger validate` & `dagger dry-run`
```

Spindle manifest (`spindle.json`):
- `identifier`: `"dagger"`
- `permissions`: `["interceptor", "generation", "generation_parameters", "presets", "chats", "chat_mutation"]`
- `requested_capabilities`: `[]` (verified in tests against Lumiverse's static scanner patterns — zero `new Function` / `eval` / `fs` / `http`!)
- `interceptorTimeoutMs`: `180000`

---

## 9. Acceptance Criteria Checklist (MVP vs. v1.1+)

### MVP (Building Now)
- [ ] **MVP-1 (Schema & Validator):** YAML 1.2 & JSON parsing + full `schemaVersion: 1` validation (typed ports, discriminated `DaggerNode`, reserved namespaces, cycle detection, Phase 1/2 partitioning, cache-stability warnings, structured diagnostics).
- [ ] **MVP-2 (AST Expr & RNG):** Safe zero-`eval` tree-walking expression evaluator (`expr` node, arithmetic/`clamp`, list/object/string built-ins, `empty(0) === false`, deterministic `rand(salt)` / `chance(p, salt)`).
- [ ] **MVP-3 (Lazy DAG Executor):** Concurrent demand-driven executor supporting `template`, `messages`, `inference`, `expr`, `map`, lazy `select`, `macro`, `triggerChance` probabilistic skipping, intra-turn promise dedup, and per-node `onError` (`fail | default | mock`).
- [ ] **MVP-4 (Messages & Budgeting):** Prefix-stable `messages` assembler (`stable_prefix`, `budgeted_history` with hysteresis chunk drop, `volatile_suffix`) backed by `__isChatHistory` (`lumi:history`) + explicit `{ model }` token counting.
- [ ] **MVP-5 (Spindle Backend Core):** Opt-in `registerInterceptor` (`match.presetField` + `match.generationTypes`), `Boolean(context.dryRun ?? context.isDryRun)` guard, `spindle.generate.raw` + semantic slot routing (`spindle.userStorage` bindings + chat-default fallback), provider-normalized structured output (OpenAI `strict` + `json_object` fallback, Gemini, Anthropic `tool_calls[0].args`), zero-`eval` JSON Schema validator, and `lumi:*` shim.
- [ ] **MVP-6 (Phase 1↔2 Lifecycle & `swipe_dates` Trackers):** `GENERATION_STARTED` correlation + Phase 1 Run Record reuse, Phase 1 swipe LRU memoization (with `parentContentHash` + slot key), Phase 2 on `GENERATION_ENDED` (ignoring errors/`impersonate`, persisting `pre`-only trackers), `GENERATION_STOPPED` marker preserving `pre` values, Phase 2→Turn N+1 barrier (raced with `context.signal`), deletion-only cancellation, `continue` parent-anchoring, `bySwipeDate` storage with per-message write mutex + `contentHash` stale detection.
- [ ] **MVP-7 (Lean Frontend):** Preset Editor Tab (enable toggle, YAML/JSON editor + diagnostics, slot→connection mapper, import/export), live `"Evaluating derivation..."` chat bar, virtualizer-safe Tracker Footer (display, stale badge, click-to-edit, Re-run/Extract), and Trace Inspector Drawer Tab.
- [ ] **MVP-8 (CLI, Reference Preset & Verification):** `dagger validate` + `dagger dry-run`, runnable reference preset [threadbare-zp-council.yaml](file:///home/ubuntu/Projects/dagger/examples/threadbare-zp-council.yaml) (Threadbare-inspired + Zero Parades voice council with `triggerChance`), full unit/integration test suite, `bun build` bundle test, and Spindle static-scanner compliance test (`requested_capabilities: []`).

### Deferred to v1.1+ (Schema Fields Preserved in `schemaVersion: 1`)
- [ ] **V1.1-1:** `shim: true` virtual provider resolution & `bindings.overrides` runtime rewiring (fields accepted in schema; validator emits clear "not yet enabled in v1.0" error if used).
- [ ] **V1.1-2:** `spindle.decisions.evaluate` (`mode: 'decision'` + `decisionSlots` connection bindings).
- [ ] **V1.1-3:** Depth insertions inside `budgeted_history` and `scope: 'character'` group-chat tracker scoping.
- [ ] **V1.1-4:** Shared module catalog Drawer Tab (ZIP import/export + vendor-into-preset) and CLI `pull`/`push` against `/api/v1/presets/:id` (with `expected_cache_revision`).
