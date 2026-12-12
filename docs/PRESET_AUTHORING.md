# Dagger Preset Authoring Guide

Dagger lets you replace a flat prompt template with a typed, cache-friendly **DAG (Directed Acyclic Graph)** of prompt blocks, auxiliary LLM calls, safe expressions, and out-of-band trackers.

A complete working preset is included in [examples/threadbare-zp-council.yaml](../examples/threadbare-zp-council.yaml). For runtime internals, see [docs/ARCHITECTURE.md](ARCHITECTURE.md).

---

## 1. Quick Start

### In Lumiverse
1. Install Dagger in Lumiverse's Spindle extensions manager.
2. Open any Loom preset in the **Preset Editor** and switch to the **Dagger** tab.
3. Paste or **Import YAML/JSON** (for example, [examples/threadbare-zp-council.yaml](../examples/threadbare-zp-council.yaml)), toggle **Enable Dagger DAG Pipeline on this preset**, and click **Validate & Apply**.
4. Map any declared **Slots** (such as `fast`, `council`, or `extractor`) to your local connections in the **Slot → Connection Bindings** section. Slots left unmapped inherit the chat's active connection.

> **Tip:** Because Lumiverse appends native Loom prompt blocks to interceptor output, keep your Loom preset's built-in prompt blocks minimal/empty when Dagger is active so the final prompt contains only what Dagger builds.

### On the Command Line
You can validate and test presets offline before loading them into Lumiverse:

```bash
# Check syntax, types, cycles, phase rules, and cache-stability warnings
bun run validate examples/threadbare-zp-council.yaml

# Simulate Phase 1 & Phase 2 using each inference node's `mock` value
bun run dry-run examples/threadbare-zp-council.yaml --seed turn-1 --user "I check the dead drop."

# Convert YAML to canonical JSON
bun run packages/cli/src/index.ts export-json examples/threadbare-zp-council.yaml
```

---

## 2. Top-Level Document Structure

Presets can be authored in **YAML 1.2** (Core Schema — unquoted `off`, `on`, `yes`, `no` stay strings, not booleans) or **JSON**.

```yaml
schemaVersion: 1
enabled: true

meta:
  name: "My Pipeline"
  description: "Optional human-readable summary"
  author: "your-name"

slots:
  drafter:
    tier: fast
    description: "Cheap/fast model for rough beats"
    maxContextTokens: 24000
  extractor:
    tier: structured
    requiresStructuredOutput: true

modules:
  core:
    namespace: core
    trackers: { ... }
    nodes: { ... }

entry:
  reply:
    messages: core:reply_prompt     # Required: must resolve to type `messages`
    parameters: core:gen_params     # Optional: must resolve to type `json`
    onContinue: passthrough_native  # 'passthrough_native' (default) | 'run'
  trackers: "*"                     # '*' (all trackers) or list of "ns:tracker" FQNs

runtime:
  barrierTimeoutMs: 6000            # Max wait for previous turn's Phase 2 trackers (ms)
  defaultNodeTimeoutMs: 30000       # Default per-inference-node timeout (ms)
  onStop: manual                    # 'manual' (default) | 'extract_if_min_chars'
  onStopMinChars: 120
```

### Identifiers & Reserved Names
- All module keys, `namespace` values, node IDs, slot names, input names, and tracker names must match `/^[a-zA-Z_][a-zA-Z0-9_]*$/` (letters, digits, underscores; cannot start with a digit).
- **Reserved namespaces:** `tracker`, `lumi`, `reply` cannot be used as a module `namespace`.
- **Reserved node ID:** `reply` cannot be used as a node ID (to avoid ambiguity with `reply.text`).
- **Reserved structured property:** `raw` cannot be used inside `schema.properties` (structured inference nodes automatically expose `.raw`).

---

## 3. Slots & Connection Routing

A **slot** is a portable, semantic capability name (like `council`, `drafter`, or `extractor`) instead of a hardcoded machine-local connection ID.

```yaml
slots:
  council:
    tier: fast                      # 'inherit_chat' | 'fast' | 'structured' | 'smart'
    description: "Fast cheap model for voice chimes"
    requiresStructuredOutput: false
    maxContextTokens: 16000
```

- Any `inference` node references a declared slot via `slot: <name>`, or uses `slot: inherit_chat` directly without declaring a slot.
- At runtime, Dagger resolves a slot's connection in this order:
  1. Explicit user binding for that exact slot name (`bindings[slot]`).
  2. Explicit user binding for the slot's `tier` (when `tier` is not `inherit_chat`).
  3. The chat's active connection.
  4. The user's default connection.

---

## 4. Ports, Types & `PortRef` Syntax

Dagger is **strictly typed**. Mismatched port types or unknown references are rejected during validation.

### Port Types
- Scalars: `text`, `number`, `boolean`
- Structured / chat: `json`, `messages`
- Lists: `list<text>`, `list<number>`, `list<boolean>`, `list<json>`

### Referencing Ports (`PortRef`)
| Reference | Meaning | Where Valid |
|---|---|---|
| `nodeId` | Primary port of a node in the same module | Inside `modules.<id>` |
| `nodeId.port` | Named port of a node in the same module | Inside `modules.<id>` |
| `ns:nodeId` | Primary port of a node in module namespace `ns` | Anywhere (required in `entry`) |
| `ns:nodeId.port` | Named port of a node in module namespace `ns` | Anywhere (required in `entry`) |
| `tracker:name.prev` | Previous turn's tracker value (same module) | Phase 1 & Phase 2 |
| `tracker:ns:name.prev` | Previous turn's tracker value (qualified) | Phase 1 & Phase 2 |
| `tracker:name.settled` / `tracker:ns:name.settled` | Current turn's settled tracker value | Phase 1 only if `phase: pre`; Phase 2 for `pre` or `post` |
| `reply.text` | The assistant's newly generated reply text | **Phase 2 only** |
| `lumi:<source>` | Built-in Lumiverse context shim | Phase 1 & Phase 2 |

> **Implicit primary port:** You can omit `.port` only on single-output nodes: `template` (`.text`), `macro` (`.text`), `messages` (`.messages`), `inference` with `mode: text` (`.text`), single-expression `expr` (`.value`), `map` (`.value`), and `select` (`.value`). Multi-port nodes (`inference` with `mode: structured`, or `expr` with `outputs:`) require an explicit `.port`.

### Built-in `lumi:*` Sources
| `PortRef` | Type | Contents |
|---|---|---|
| `lumi:char` | `text` | Character name (`{{char}}`) |
| `lumi:user` | `text` | User persona name (`{{user}}`) |
| `lumi:persona` | `text` | Active user persona text |
| `lumi:description` | `text` | Character description |
| `lumi:personality` | `text` | Character personality summary |
| `lumi:scenario` | `text` | Scenario text |
| `lumi:last_user_message` | `text` | Most recent user message |
| `lumi:last_char_message` | `text` | Most recent character message |
| `lumi:history` | `messages` | Chat history messages (marked `__isChatHistory: true`) |
| `lumi:native_messages` | `messages` | Full unmodified messages passed into the interceptor |
| `lumi:world_info_text` | `text` | Activated World Info entries joined by `\n\n` |
| `lumi:world_info_items` | `list<json>` | Raw activated World Info entry objects |
| `lumi:memories_text` | `text` | Chat memory chunks joined by `\n\n` |
| `lumi:memories_items` | `list<json>` | Raw chat memory chunk objects |
| `lumi:generation_type` | `text` | e.g. `normal`, `regenerate`, `swipe`, `continue` |
| `lumi:is_continue` | `boolean` | `true` when `generation_type === 'continue'` |

---

## 5. Node Reference

### Common Node Options (`NodeBase`)
Every node supports these optional fields:
- `cache`: `'turn' | 'none'`
  - `'turn'` memoizes Phase 1 outputs across swipes from the same parent message and keeps RNG deterministic per turn.
  - `'none'` re-runs and re-rolls RNG on each swipe (intra-turn references still deduplicate so two consumers get the same result).
  - Defaults: `'none'` for `inference` (`mode: text`) and committing `macro` nodes (`commit: true` always forces `'none'`); `'turn'` for all other nodes.
- `triggerChance`: number in `[0, 1]`
  - If a deterministic turn/swipe roll is `>= triggerChance`, the node is skipped cleanly without running or calling an LLM, returning `skipValue` (or the port's zero value such as `""`, `0`, `false`, `[]`, `{}`).
- `skipValue`: typed fallback value returned when skipped by `triggerChance`.
- `onError`: `'fail' | 'default' | 'mock'`
  - Default is `'fail'` for nodes required by `entry.reply` and Phase 2 nodes; `'default'` for optional Phase 1 nodes.
- `fallback`: typed value returned when `onError: default` recovers from an error.

---

### 5.1 `template` — String Interpolation
Primary output: `.text` (`text`).

```yaml
council_brief:
  kind: template
  inputs:
    char: lumi:char
    focus: tracker:zp:scene_focus.prev
    last_user: lumi:last_user_message
  collapseEmptyLines: true          # Default true: collapses 3+ newlines to \n\n
  template: |
    Character: {{char}}
    Scene focus: {{focus}}
    Latest action: {{last_user}}
```

**Template rules (also apply to `messages` blocks and `inference` prompts):**
- Every `{{key}}` must appear in the node's `inputs` map (inline `{{lumi:char}}` is a validation error).
- Only scalar inputs (`text`, `number`, `boolean`) can be interpolated directly. To include a `list<text>` or `json`, format it first in an `expr` node (e.g., `join(items, "\n")`).
- Values are inserted in a **single pass** and never re-scanned for `{{...}}` macros, preventing prompt/macro injection from drafts or chat text.
- Escape a literal double brace with `\{{`.

---

### 5.2 `messages` — Cache-Friendly Prompt Assembly
Primary output: `.messages` (`messages`).

A `messages` node builds an ordered message array: `[...stable_prefix, ...budgeted_history, ...volatile_suffix]`. Empty blocks (after trimming whitespace) are automatically omitted.

```yaml
reply_prompt:
  kind: messages
  inputs:
    rules: spine_rules
    world: world_context
    wi: lumi:world_info_text
    council_dir: zp:direction_block
  stable_prefix:
    - role: system
      content: "{{rules}}"
    - role: system
      content: "{{world}}"
  allowDynamicPrefix: false         # Set true to silence cache-stability warnings
  budgeted_history:
    source: lumi:history            # Must have type `messages`
    reserveTokens: 2048             # Reserved for model reply + safety margin
    chunkDropMessages: 6            # Drop oldest messages in chunks of 6 (default 6)
    # maxTokens: 16000              # Optional explicit token cap for history slice
    # maxMessages: 40               # Optional hard cap on recent messages
  volatile_suffix:
    - role: system
      content: "{{wi}}"
    - role: system
      content: "{{council_dir}}"
```

**Why split `stable_prefix` vs `volatile_suffix`?**
Provider prompt/KV caches match exact message prefixes from the top down. Keeping static instructions and character info in `stable_prefix` and putting per-turn World Info, trackers, voice chimes, or drafts in `volatile_suffix` ensures your prefix stays cache-hot. Validator lint warns (`CACHE_DYNAMIC_PREFIX`) if a dynamic node feeds `stable_prefix`.

**How `budgeted_history` works:**
- If `maxTokens` is set, it budgets the history slice directly to `maxTokens`.
- Otherwise it uses the active preset's `(max_context_length - max_tokens) - reserveTokens - fixedTokens` (where `fixedTokens` is the size of `stable_prefix` + `volatile_suffix`).
- When history overflows, it drops `chunkDropMessages` oldest messages at a time so the history prefix doesn't shift on every single turn.

---

### 5.3 `inference` — Auxiliary LLM Calls (`text` or `structured`)

#### Text Inference
Primary output: `.text` (`text`).

```yaml
voice_shadowplay:
  kind: inference
  slot: council
  mode: text
  reasoning: "off"                  # 'off' (default) | 'inherit' | { source: 'custom', effort: 'low' }
  cache: none
  triggerChance: 0.35
  skipValue: ""
  onError: default
  fallback: ""
  inputs:
    brief: council_brief
  systemPrompt: |
    Give ONE sharp 1–2 sentence directional interjection. Prefix with "[SHADOWPLAY] ".
  prompt: "{{brief}}"
  parameters:
    temperature: 0.8
    max_tokens: 90
  timeoutMs: 15000
  mock: "[SHADOWPLAY] Check sightlines before touching the drop."
```

- Provide **either** `prompt` (with optional `systemPrompt`) **or** `messages` (a `PortRef` of type `messages`, e.g., from a `messages` node). Setting both `messages` and `systemPrompt` is a validation error.

#### Structured JSON Inference
Outputs: named ports matching `schema.properties` **plus** `.raw` (`json`).

```yaml
pressure_extract:
  kind: inference
  slot: extractor
  mode: structured
  reasoning: "off"
  structuredMode: auto              # 'auto' (default) | 'strict' | 'json_object'
  onError: mock
  inputs:
    reply: reply.text
    ftg: tracker:zp:fatigue.prev
  prompt: |
    Current FTG={{ftg}}. Return integer ftg_delta (-2..2) and scene_focus:
    {{reply}}
  schema:
    type: object
    additionalProperties: false
    required: [ftg_delta, scene_focus]
    properties:
      ftg_delta: { type: integer }
      scene_focus: { type: string }
  mock:
    ftg_delta: 0
    scene_focus: "Rain-slicked dead drop"
```

- Supported JSON Schema types: `string` (`text`), `number` / `integer` (`number`), `boolean` (`boolean`), `object` (`json`), `array` (`list<T>`). `enum` and `description` are also supported.
- Under `structuredMode: 'auto'`, Dagger automatically adapts across OpenAI/OpenRouter (`strict: true` with `json_object` fallback), Google Gemini (`responseJsonSchema`), and Anthropic (forced tool use, with reasoning forced `off`).

---

### 5.4 `expr` — Safe Pure Expressions
Outputs: `.value` (`outputType`) when using `expr`, or named ports when using `outputs`.

```yaml
# Single output
direction_block:
  kind: expr
  outputType: text
  inputs:
    chorus: council_chorus
    ftg: tracker:zp:fatigue.prev
  expr: 'empty(chorus) ? "" : "Pressures: FTG " + str(ftg) + "/10\n" + chorus'

# Multiple named outputs sharing the same inputs
calc_pressures:
  kind: expr
  inputs:
    ftg_prev: tracker:zp:fatigue.prev
    ftg_d: pressure_extract.ftg_delta
    anx_prev: tracker:zp:anxiety.prev
    anx_d: pressure_extract.anx_delta
  outputs:
    fatigue:
      type: number
      expr: "clamp(ftg_prev + ftg_d, 0, 10)"
    anxiety:
      type: number
      expr: "clamp(anx_prev + anx_d, 0, 10)"
```

#### Operators & Semantics
- Arithmetic: `+` (numbers or string+string concatenation), `-`, `*`, `/`, `%`, unary `-`. Division/modulo by `0` raises a node error (handled by `onError`).
- Comparison & Logic: `==`, `!=` (structural equality on objects/arrays), `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`, ternary `cond ? a : b`, nullish coalescing `a ?? b`.
- Literals & access: numbers, `'...'` / `"..."` strings, `true`, `false`, `null`, arrays `[a, b]`, objects `{ k: v }`, property `obj.prop`, index `arr[i]` (missing keys/out-of-bounds return `undefined`, pair with `??`).
- `empty(x)` is `true` for `undefined`, `null`, `""`, `[]`, `{}` — and **`false` for `0` and `false`**.

#### Built-in Functions
| Category | Functions |
|---|---|
| Math | `clamp(x, min, max)`, `min(a, ...)`, `max(a, ...)`, `round(x)`, `floor(x)`, `ceil(x)`, `abs(x)` |
| Collections | `contains(listOrStr, item)`, `append(list, item)`, `remove(list, item)`, `unique(list)`, `len(x)`, `join(list, sep)`, `compact(list)`, `slice(listOrStr, start, end?)`, `keys(obj)`, `merge(objA, objB)` |
| Strings & checks | `str(x)`, `trim(s)`, `lower(s)`, `upper(s)`, `empty(x)`, `replace(s, from, to)` |
| Randomness | `rand(salt?)` (float in `[0, 1)`), `chance(p, salt?)` (boolean) |

---

### 5.5 `map` — Static Value Lookup
Primary output: `.value` (`outputType`). Maps a scalar input (`text | number | boolean`, compared via `String(val)`) to a static literal value.

```yaml
mode_directive:
  kind: map
  input: tracker:core:scene_mode.settled
  outputType: text
  cases:
    combat: "Tactical, punchy pacing."
    social: "Subtext-heavy dialogue."
  default: "Atmospheric exploration pacing."
```

---

### 5.6 `select` — Lazy Branch Routing
Primary output: `.value` (`outputType`). Evaluates `on` first, then evaluates **only** the matching branch `PortRef` (or `default`). Unchosen branches never execute.

```yaml
chosen_prompt:
  kind: select
  on: core:scene_classifier.mode
  outputType: messages
  cases:
    combat: combat:prompt
    social: social:prompt
  default: core:default_prompt
```

---

### 5.7 `macro` — Raw Lumiverse Macro Expansion
Primary output: `.text` (`text`). Evaluates a raw Lumiverse macro string (such as `{{getvar::hp}}`).

```yaml
hp_var:
  kind: macro
  template: "{{getvar::hp}}"
  commit: false                     # Default false; never commits during dry-run
```

If `commit: true`, Dagger forces `cache: none` so side-effecting macros are never skipped on swipes.

---

## 6. Trackers (`pre` and `post`)

Trackers store per-message state out-of-band in `message.metadata.dagger.bySwipeDate` and render as clickable pills beneath assistant messages.

```yaml
modules:
  zp:
    namespace: zp
    trackers:
      scene_mode:
        label: "Mode"               # Optional footer pill label
        type: text                  # Any PortType except 'messages'
        initial: "exploration"      # Must match `type`
        phase: pre                  # 'pre' (Phase 1) or 'post' (Phase 2)
        sink: "beats.mode"          # PortRef computing the settled value
      fatigue:
        label: "FTG"
        type: number
        initial: 0
        phase: post
        sink: "calc_pressures.fatigue"
```

### `phase: pre` vs `phase: post`
- **`phase: pre`:** Computed in Phase 1 before the main reply streams. Its `.settled` port (`tracker:ns:name.settled`) can be read by Phase 1 prompt nodes on the **same turn**, as well as Phase 2 nodes.
- **`phase: post`:** Computed in Phase 2 after the reply finishes, so its sink can read `reply.text`. Phase 1 nodes can read its `.prev` port (`tracker:ns:name.prev`) from the previous turn, **not** its `.settled` port.
- **Footer UX:** Users can click any pill to edit its value manually, or click **Re-run trackers** (or **Extract trackers** after stopping a stream) to re-evaluate Phase 2. Manually edited messages show a **Stale (edited)** badge until re-run or edited.

---

## 7. Common Authoring Patterns

### Pattern 1: Probabilistic Voice Council (`triggerChance` + `compact` + `join`)
Give each voice node `triggerChance: 0.25`–`0.40`, `skipValue: ""`, `onError: default`, `fallback: ""`, and `cache: none`. Combine them in an `expr` node:

```yaml
council_chorus:
  kind: expr
  outputType: text
  inputs:
    v1: voice_doppelgang
    v2: voice_shadowplay
    v3: voice_sensors
  expr: 'join(compact([trim(v1), trim(v2), trim(v3)]), "\n")'
```

Skipped voices cost zero tokens and drop cleanly out of `compact(...)`. When no voices fire, `council_chorus` is `""`, and `volatile_suffix` omits empty blocks automatically.

### Pattern 2: Bounded Numeric Trackers (`reply.text` + `clamp`)
Extract small deltas in a `structured` inference node (`phase: post` sink chain) instead of asking the model to rewrite absolute totals, then apply `clamp(prev + delta, min, max)` in an `expr` node.

---

## 8. Validation Codes & Reserved v1.1 Features

| Code | Meaning & Fix |
|---|---|
| `UNDECLARED_TEMPLATE_INPUT` | `{{foo}}` in a template/prompt is missing from that node's `inputs` map. |
| `INVALID_TEMPLATE_TYPE` | Tried to interpolate `messages`, `json`, or `list<T>` directly into `{{foo}}`. Format it via `expr` first. |
| `PHASE_VIOLATION` | A Phase 1 node referenced `reply.text` or a `phase: post` tracker's `.settled` port. Use `.prev` or move the node to Phase 2. |
| `CACHE_DYNAMIC_PREFIX` | Warning: a dynamic node/input feeds `messages.stable_prefix`. Move it to `volatile_suffix` or set `allowDynamicPrefix: true`. |
| `UNREACHABLE_NODE` | Warning: node is not reachable from `entry.reply` or active `entry.trackers` and will never run. |
| `DEFERRED_FEATURE` | You used a schema field reserved for v1.1 (`shim: true`, `imports`, `bindings.overrides`, `bindings.resolveShims`, `decisionSlots`, `mode: decision`, or `scope: character`). Remove it for v1.0. |
