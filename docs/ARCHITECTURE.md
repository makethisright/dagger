# Dagger Architecture Overview

**Dagger** is a declarative DAG-based prompt assembler, multi-connection turn orchestrator, and out-of-band swipe-aligned tracker extension for [Lumiverse](https://github.com/prolix-oc/Lumiverse) (**Spindle**).

This document describes the implemented architecture in `v0.1.0` (`schemaVersion: 1`). For the original design contract and v1.1+ roadmap, see [docs/SPEC.md](SPEC.md). For authoring presets, see [docs/PRESET_AUTHORING.md](PRESET_AUTHORING.md).

---

## 1. Workspace & Package Topology

Dagger is organized as a Bun workspace with three packages and a root plugin build entrypoint:

```text
dagger/
├── spindle.json                     # Spindle manifest (identifier: "dagger", requested_capabilities: [])
├── package.json                     # Root scripts: build, test, typecheck, validate, dry-run
├── packages/
│   ├── core/                        # @dagger/core — Pure TypeScript engine (zero Spindle/Node fs deps)
│   │   └── src/
│   │       ├── schema.ts            # Canonical schemaVersion: 1 types & lumi:* port map
│   │       ├── parse.ts             # YAML 1.2 (core schema) / JSON parser & serializers
│   │       ├── json-schema.ts       # Zero-eval JSON Schema validator & OpenAI/Gemini normalizers
│   │       ├── refs.ts              # PortRef parser & single-pass template renderer
│   │       ├── expr.ts              # Zero-eval tokenizer, recursive-descent parser & AST evaluator
│   │       ├── hash.ts              # Deterministic 128-bit FNV-1a hashing, SplitMix32 PRNG, canonical JSON
│   │       ├── validate.ts          # Static type checker, cycle detector, phase partitioner, cache lint
│   │       └── executor.ts          # Demand-driven Phase 1 & Phase 2 DAG executor + TurnMemoCache
│   ├── plugin/                      # @dagger/plugin — Lumiverse Spindle host integration
│   │   └── src/
│   │       ├── backend.ts           # Spindle backend entry (calls createDaggerBackend(spindle))
│   │       ├── backend-runtime.ts   # Interceptor, lifecycle events, Phase 2 barrier, RPC handlers
│   │       ├── provider-adapter.ts  # Provider-normalized structured output & retry over spindle.generate.raw
│   │       ├── tracker-store.ts     # swipe_dates-keyed storage, .prev traversal, KeyedMutex
│   │       ├── protocol.ts          # Typed Frontend <-> Backend RPC message union
│   │       └── frontend.ts          # Preset Editor tab, status bar, tracker footer, Trace Drawer tab
│   └── cli/                         # @dagger/cli — Standalone validation, dry-run, and export CLI
│       └── src/index.ts
├── examples/
│   └── threadbare-zp-council.yaml   # Reference preset (ThreadBare spine + ZERO PARADES voice council)
└── dist/                            # Bundled outputs referenced by spindle.json
    ├── backend.js                   # Built from packages/plugin/src/backend.ts (--target bun)
    └── frontend.js                  # Built from packages/plugin/src/frontend.ts (--target browser)
```

### Separation of Concerns

- **`@dagger/core`** has no dependency on `lumiverse-spindle-types` or Node/Bun filesystem APIs. Both the browser frontend (`packages/plugin/src/frontend.ts`) and the Bun backend (`packages/plugin/src/backend-runtime.ts`) import the exact same parser, validator, and executor.
- **`@dagger/plugin`** implements `RuntimeHost` on top of Spindle APIs (`spindle.registerInterceptor`, `spindle.generate.raw`, `spindle.connections`, `spindle.macros`, `spindle.tokens`, `spindle.chat`, `spindle.chats`, `spindle.presets`, `spindle.userStorage`, `spindle.files`).
- **`@dagger/cli`** implements an offline fixture `RuntimeHost` so presets can be validated and dry-run locally without a running Lumiverse server.

---

## 2. Single Canonical Schema & Storage Boundaries

Dagger avoids a separate "source YAML vs. compiled IR" split:

1. **Preset storage (`preset.metadata.dagger`):** A preset document (`schemaVersion: 1`) is stored directly inside the Lumiverse Loom preset's `metadata.dagger` object. It is preserved across Lumiverse preset import/export.
2. **User-local slot bindings (`spindle.userStorage`):** Machine-local connection IDs and model overrides are never embedded in `preset.metadata.dagger`. Instead, the backend stores a `Record<string, SlotBinding>` at `settings/slot-bindings.json` via `spindle.userStorage`.
3. **In-memory planning:** On every validation or turn execution, `validatePresetDocument()` parses/checks the document and produces an `ExecutionPlan` in memory (type map, dependency edges, `replyAncestors`, `phase1Nodes`, `phase2OnlyNodes`, `preTrackers`, `postTrackers`, and `cacheWarnings`).
4. **YAML 1.2 Core Schema:** `parsePresetText()` parses YAML via `yaml` with `{ schema: 'core', uniqueKeys: true, strict: true }` so unquoted values like `off` or `on` remain strings instead of being coerced to booleans.

---

## 3. Static Validation & Two-Phase Partitioning

Before any node executes, `validatePresetDocument()` ([validate.ts](../packages/core/src/validate.ts)) runs a two-pass static analysis:

```mermaid
flowchart TD
    Doc["Raw Preset Document"] --> Pass1["Pass 1: Modules, Namespaces, Nodes & Trackers"]
    Pass1 --> Ports["Compute Node Output Ports & Primary Ports"]
    Ports --> Pass2["Pass 2: Resolve PortRefs, Template Inputs & Expr ASTs"]
    Pass2 --> Roots["Partition Reachability Roots"]
    Roots --> P1["Phase 1 Walk: entry.reply + phase: pre trackers"]
    Roots --> P2["Phase 2 Walk: phase: post trackers"]
    P1 --> Lint["Cache-Stability Lint on stable_prefix"]
    P2 --> Lint
    Lint --> Plan["ExecutionPlan"]
```

Key static guarantees enforced during validation:

- **Namespace & ID rules:** Module IDs, namespaces, node IDs, slot names, input keys, and tracker names must match `/^[a-zA-Z_][a-zA-Z0-9_]*$/`. Namespaces `tracker`, `lumi`, and `reply` are reserved, as is node ID `reply` and structured schema property `raw`. Duplicate non-shim namespaces are errors.
- **Strict port typing:** Every `PortRef` resolves to one of nine `PortType`s (`text`, `messages`, `number`, `boolean`, `json`, `list<text>`, `list<number>`, `list<boolean>`, `list<json>`). Omitting `.port` is only valid on nodes with a single `primaryPort`.
- **Template & expression checks:** Every `{{key}}` placeholder in `template`, `messages`, or `inference` nodes must exist in that node's `inputs` and have a scalar type (`text | number | boolean`). Every `expr` string is parsed at validation time to catch syntax errors, undeclared input identifiers, and unknown function calls.
- **Cycle & phase-violation detection:** Phase 1 graph walks reject references to `reply.text` or `tracker:<ns>:<name>.settled` for `phase: 'post'` trackers (`PHASE_VIOLATION`). Cycles across nodes or `pre` trackers emit `CYCLE_DETECTED`.
- **Unreachable & cache-lint warnings:** Nodes unreachable from `entry.reply` or `entry.trackers` emit `UNREACHABLE_NODE`. Dynamic sources (inference nodes, macros, `triggerChance` nodes, trackers, or dynamic `lumi:*` sources) feeding `messages.stable_prefix` emit `CACHE_DYNAMIC_PREFIX` unless `allowDynamicPrefix: true` is set.
- **v1.1 reserved fields:** Schema fields preserved for v1.1 (`shim: true`, `imports`, `bindings.overrides`, `bindings.resolveShims`, `decisionSlots`, `inference.mode: 'decision'`, `tracker.scope: 'character'`) are recognized and rejected cleanly with `DEFERRED_FEATURE`.

---

## 4. Two-Phase Turn Lifecycle in Lumiverse

A turn splits cleanly into **Phase 1** (pre-reply prompt assembly inside Lumiverse's interceptor pipeline) and **Phase 2** (post-reply tracker extraction after generation finishes).

```mermaid
sequenceDiagram
    participant U as Lumiverse / User
    participant B as Dagger Backend
    participant E as Core Executor
    participant M as Aux LLM Slots

    U->>B: GENERATION_STARTED (generationId, chatId, targetMessageId)
    U->>B: Interceptor (messages, context)
    Note over B: Wait on in-flight Phase 2 barrier (<= 6s, raced vs signal)
    B->>B: resolvePrevTrackers() from prior swipe_dates snapshots
    B->>E: executePhase1(plan)
    E->>M: Concurrent auxiliary inference / voices (spindle.generate.raw)
    M-->>E: Text / structured responses
    E-->>B: Phase1Result (messages, parameters, preTrackerValues, nodeOutputs, trace)
    B->>B: Stash Phase1RunRecord by generationId
    B-->>U: Return assembled messages + breakdown hints
    U->>U: Stream final reply on active chat connection
    U->>B: GENERATION_ENDED (generationId, chatId, messageId, content)
    B->>E: executePhase2(plan) reusing Phase1RunRecord outputs
    E->>M: Post-turn structured extraction (reply.text)
    M-->>E: Settled values
    E-->>B: Phase2Result
    B->>B: persistSwipeSnapshot() keyed by swipe_dates[idx]
    B-->>U: dagger:trackers_updated + dagger:trace_updated
```

### Lifecycle Details (`backend-runtime.ts`)

1. **Interceptor Registration:** Registered at `priority: 100`, `required: true`, matching `presetField: { path: ['enabled'], oneOf: [true] }` and `generationTypes: ['normal', 'regenerate', 'swipe', 'continue']` (`impersonate` and `quiet` are excluded). Dry-run checks use `Boolean(context.dryRun ?? context.isDryRun)` inside the handler.
2. **Continue Handling:** When `context.generationType === 'continue'` and `entry.reply.onContinue !== 'run'` (default `'passthrough_native'`), Dagger returns the native `messages` array untouched while still stashing a `Phase1RunRecord` that preserves the swipe's existing `preValues` and `parentRef` for Phase 2.
3. **Run Record Reuse:** `GENERATION_ENDED` looks up the `Phase1RunRecord` by `generationId` (falling back to `latestPhase1ByChat`). Phase 2 reads Phase 1 node outputs directly from `Phase1RunRecord.nodeOutputs` and **never re-executes Phase 1 nodes**.
4. **Pre-Only Trackers:** Even when `plan.postTrackers.length === 0`, `GENERATION_ENDED` persists `preTrackerValues` into `bySwipeDate[swipeKey]` so Phase 1 trackers are stored and displayed.
5. **User-Stopped Streams (`GENERATION_STOPPED`):** Persists settled `preValues` combined with inherited `.prev` values under `status: 'stopped'`, allowing the user to click **Extract trackers** in the footer later.

---

## 5. Demand-Driven DAG Execution, Caching & Concurrency

Both Phase 1 and Phase 2 share `createNodeEvaluator()` ([executor.ts](../packages/core/src/executor.ts)):

### Demand-Driven Evaluation & Dedup
- Nodes are pulled lazily from the phase's roots (`entry.reply.{messages, parameters}` + `preTrackers` in Phase 1; `postTrackers` in Phase 2).
- `select` evaluates `on` first and only resolves the matching case (or `default`) branch — unchosen branches never run.
- Within a turn, `inTurnPromises` guarantees **intra-turn deduplication**: even if a node has `cache: 'none'` and is referenced by multiple downstream consumers, it executes at most once per turn.

### Probabilistic Triggering (`triggerChance`) & Deterministic RNG
- Before executing a node with `triggerChance < 1`, the evaluator rolls `seededRandom(`${rngSeed}:trigger`)` using SplitMix32.
- If `roll >= triggerChance`, no inputs or LLM calls are invoked; the node immediately resolves to `skipValue` (or its port type's zero value) with trace status `skipped_chance`.
- **Seeding:**
  - `cache: 'turn'` uses `turnBaseSeed` (`hashString(chatId|parentMessageId|parentSwipeKey|parentContentHash)`), making `triggerChance`, `rand(salt)`, and `chance(p, salt)` identical across swipes from the same parent.
  - `cache: 'none'` (default for `inference(mode: 'text')` and committing `macro` nodes) uses `swipeSeed` (`hashString(turnBaseSeed|swipeNonce)`), re-rolling cleanly on every swipe.

### Cross-Swipe Memoization (`TurnMemoCache`)
- Bounded 256-entry LRU cache consulted in Phase 1 for `inference` and non-committing `macro` nodes when `cachePolicy === 'turn'`.
- Cache key encodes `chatId`, `presetHash`, `parentMessageId`, `parentSwipeKey`, `parentContentHash`, slot connection+model key, node FQN, and resolved request payload hash.
- Cache is invalidated for a chat on external `MESSAGE_EDITED` events and cleared globally when slot bindings change.

### Turn Barrier & Cancellation
- **Phase 2 → Turn N+1 Barrier (`awaitPhase2Barrier`):** Before Phase 1 resolves `.prev` trackers, it awaits any `inFlightPhase2` jobs in the same `chatId` (excluding the currently staged target message) up to `runtime.barrierTimeoutMs` (default `6000` ms), raced against `context.signal` so user Stop remains instant.
- **Placeholder Registration:** `GENERATION_ENDED` registers an `inFlightPhase2` placeholder synchronously before any `await`, closing the race window if the user immediately sends Turn N+1.
- **Deletion-Only Cancellation:** Phase 2 jobs abort **only** on `MESSAGE_SWIPED` (`action === 'deleted'`), `MESSAGE_DELETED` (matching target or parent message), a newer generation/re-run targeting the same `(chatId, messageId, swipeKey)`, or extension unload — never on swipe navigation.

### Error Policies
- Default `onError` is `'fail'` for `replyAncestors` and Phase 2 nodes, and `'default'` for optional Phase 1 nodes (such as pre-trackers not needed by `entry.reply`).
- `'fail'` aborts sibling Phase 1 branches via a turn-scoped `AbortController` and throws `UpstreamFailureError` (avoiding duplicate recovery downstream).
- `'default'` recovers with `node.fallback` (or typed zero defaults); `'mock'` recovers with `node.mock`.

---

## 6. Prompt Assembly, History Budgeting & Provider Inference

### Prefix-Stable `messages` & Hysteresis Budgeting
`MessagesNode` assembles `[...stable_prefix, ...budgeted_history, ...volatile_suffix]`, filtering out empty blocks after trimming.
When `budgeted_history` exceeds available tokens:
1. Optional `maxMessages` trims oldest messages first.
2. Budget resolves to `budgeted_history.maxTokens`, or else `defaultMaxContextTokens - reserveTokens - fixedTokens` (where `defaultMaxContextTokens` comes from the active Loom preset's `max_context_length - max_tokens` and `fixedTokens` is the token count of prefix + suffix).
3. Token counting uses `spindle.tokens.countMessages(msgs, { model: targetModel })` (falling back to `ceil(chars/4)` if unavailable) and binary-searches the drop index.
4. `dropCount` is snapped upward to a multiple of `chunkDropMessages` (default `6`) so the surviving history prefix remains byte-identical across multiple turns for provider KV-cache hits.

### Provider-Normalized Inference (`provider-adapter.ts`)
All auxiliary LLM calls go through `spindle.generate.raw` with explicit `connection_id`, `provider`, and `model` resolved from `spindle.userStorage` slot bindings (checking `bindings[slot]`, then `bindings[slotDecl.tier]`, then the chat's active connection, then the default connection).

For `mode: 'structured'`, `dispatchNormalizedInference()` normalizes by route:
- **Anthropic (`anthropic`, `claude`, or Claude on Vertex):** Forces `reasoning: { source: 'off' }`, passes a `dagger_output` tool with strict schema + `tool_choice: { type: 'tool', name: 'dagger_output' }`, and extracts `toolCall.args`.
- **Google Gemini (`google`, `gemini`, `google_vertex`, `vertex`):** Uses `normalizeSchemaForGemini()` (strips `additionalProperties`) with `responseMimeType: 'application/json'` and `responseJsonSchema`.
- **OpenAI / OpenAI-compatible / OpenRouter / NanoGPT:** Attempts `response_format: { type: 'json_schema', json_schema: { name: 'dagger_output', strict: true } }` via `normalizeSchemaForOpenAiStrict()`. Under `structuredMode: 'auto'`, if the endpoint rejects the schema (HTTP 400 / unsupported `json_schema` errors, excluding auth/rate-limit/5xx), it falls back once to `response_format: { type: 'json_object' }` with the JSON Schema appended to the final message and parses via `extractJsonFromText()`.
- Transient errors (`429`, `502`, `503`, `504`, rate-limit, overloaded, timeout) perform one abortable 750 ms backoff retry within the node's `timeoutMs` (default `30000` ms).

---

## 7. Out-of-Band `swipe_dates`-Keyed Tracker Persistence

Trackers live in `message.metadata.dagger.bySwipeDate[swipeKey]` rather than chat text ([tracker-store.ts](../packages/plugin/src/tracker-store.ts)):

```ts
interface SwipeTrackerSnapshot {
  status: 'settled' | 'partial' | 'stopped' | 'error' | 'manual';
  values: Record<string, unknown>; // "ns:tracker" -> value
  preValues?: Record<string, unknown>;
  errors?: Record<string, { message: string; nodeId: string; at: string }>;
  contentHash: string;
  parentRef?: { messageId: string; swipeKey: string };
  updatedAt: string;
}
```

- **Collision-free keys:** `getSwipeKey()` reads `message.swipe_dates[idx]`. If multiple swipes share the same 1-second epoch timestamp, it disambiguates with `#<ordinal>` (e.g., `1734000000#1`). If `swipe_dates` is absent, it falls back to `idx:<idx>`. Because Lumiverse splices `swipe_dates` alongside `swipes`, deleting earlier swipes never shifts or corrupts tracker snapshots.
- **Per-message write serialization:** `persistSwipeSnapshot()` serializes writes per `${chatId}|${messageId}` via `KeyedMutex`, prefers `ownMetadata` (`chat-lean-messages-v1`) or `metadata_patch` (`chat-metadata-patch-v1`) with `skipChunkRebuild: true` when supported by the host, and tracks `ownMetadataWriteCounts` for 250 ms so Dagger ignores its own `MESSAGE_EDITED` echo.
- **Backward `.prev` traversal:** `resolvePrevTrackers()` walks backward from the parent message (skipping hidden messages and snapshots with `stopped`/`error` status), collecting the newest settled/partial/manual value per tracker and filling missing trackers with `decl.initial`.
- **Stale detection & re-run:** Comparing `hashString(activeSwipeText)` against `snapshot.contentHash` detects manual message edits, marking the footer pill **Stale (edited)** and anchoring **Re-run trackers** to `snapshot.parentRef`.

---

## 8. Frontend Architecture & Security Constraints

### Frontend (`packages/plugin/src/frontend.ts`)
- **Preset Editor Tab (`ctx.ui.registerPresetEditorTab`):** YAML 1.2 / JSON editor with live client-side validation diagnostics, enable toggle, YAML/JSON file import, staged YAML export (`spindle.files`), and user-local slot-to-connection dropdowns. Preserves user comments/formatting while editing.
- **Live Status Bar (`chat_composer_above`):** Displays `Evaluating derivation: ns:node (k/n)` or `Settling tracker node: ...` plus barrier timeout warnings and Phase 1 errors.
- **Virtualizer-Safe Tracker Footer (`ctx.dom.inject`):** Observes DOM mutations via `MutationObserver` + `requestAnimationFrame` to attach tracker pills to mounted assistant bubbles, supporting inline modal editing (`dagger:edit_tracker`) and **Re-run / Extract trackers** (`dagger:rerun_trackers`).
- **Trace Inspector Drawer Tab (`ctx.ui.registerDrawerTab`):** Displays up to 10 recent `TurnTrace` records per chat (LRU capped at 16 chats on the backend, with port previews truncated at 4096 chars).

### Safe Execution & Static Scanner Compliance
`spindle.json` declares `requested_capabilities: []`. To pass Lumiverse's static backend scanner:
- Expressions use a hand-written tokenizer, recursive-descent parser, and tree-walking evaluator ([expr.ts](../packages/core/src/expr.ts)) bounded to 512 tokens, AST depth 32, and 1,000 evaluation steps — zero `eval()` or `new Function()`.
- Structured output validation uses a hand-rolled recursive validator ([json-schema.ts](../packages/core/src/json-schema.ts)) instead of code-generating libraries like Ajv.
- Backend bundles contain no `node:fs`, `child_process`, `bun:sqlite`, `process.env`, `atob`, or dynamic code execution (verified by [bundle-safety.test.ts](../packages/plugin/test/bundle-safety.test.ts)).
