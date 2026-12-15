# Dagger — Architecture & Specification (v2 Lean Cut)

> **Status:** Lean v2 architecture on `main` (original full prototype preserved on `oneshot/v1`).
> **Goal:** Keep the entire Spindle plugin around ~1,200 LOC in a single flat package, leveraging Lumiverse's Spindle worker sandbox for JS arrow-function nodes while keeping persistent data contracts clean and extensible.

---

## 1. Overview & Design Philosophy

**Dagger** is a Lumiverse (**Spindle**) extension (`spindle.json.identifier = "dagger"`) providing a declarative **DAG-based prompt assembler, multi-connection turn orchestrator, and out-of-band swipe-aligned trackers**.

### Core Principles
1. **Single Canonical Document (`schemaVersion: 1`):**
   - Stored under `preset.metadata.dagger` (authored in YAML 1.2 Core Schema or JSON, preserved by Lumiverse preset export/import).
   - Lean runtime validation on load/save checks YAML syntax, missing references, entry points, and cycles. Heavier static analysis or schema linting belongs in separate tooling importing `src/types.ts`.
2. **JS Arrow Functions Without `eval` / `new Function`:**
   - Lumiverse's `worker-runtime-sandbox.ts` unconditionally disables `eval` and `new Function` at runtime inside extension workers.
   - Instead of writing a custom DSL parser, Dagger parses real JS arrow-function expressions (`(inputs, ctx) => ...`) with `acorn` and walks the AST in ~140 lines (`src/eval-js.ts`) with a step budget and prototype-access guards. This requires `requested_capabilities: []` (zero dangerous capabilities).
3. **Cache-Friendly Post-History Dynamic Generation:**
   - Keep system prompt + chat history in `stable_prefix` + `history`, and place dynamic/probabilistic steering (e.g. a council of ZERO PARADES voices rolling on `triggerChance`) in `volatile_suffix` post-history.
4. **Out-of-Band Swipe-Aligned Trackers:**
   - Trackers live in `message.extra.spindle_metadata.dagger.bySwipeDate[swipeDateKey]`, keyed by Lumiverse's `swipe_dates[i]` timestamp (with `#ordinal` disambiguation for same-second collisions).
   - Trackers can run in `phase: 'pre'` (computed before the main reply, e.g. by a cheap model feeding into the main prompt) or `phase: 'post'` (extracted after the main reply).
5. **Strict One-Way Separation for the Visual DAG Tracer:**
   - Core records a plain JSON `TurnTrace` (`{ nodes, edges, durationMs, ... }`) per swipe snapshot.
   - A visual per-message DAG popup viewer (clickable nodes showing inputs/outputs) is intentionally excluded from core and will live in a separate optional package with a one-directional dependency on core's trace schema.

---

## 2. Canonical Schema (`preset.metadata.dagger`, `schemaVersion: 1`)

### 2.1 Node Kinds (4 Total)

1. **`template`** — Single-pass `{{var}}` string interpolation (never re-expands interpolated values, preventing macro injection from LLM outputs).
   ```yaml
   council_brief:
     kind: template
     inputs:
       char: lumi:char
       ftg: tracker:zp:fatigue.prev
     template: "Character: {{char}} | FTG: {{ftg}}/10"
   ```
2. **`fn`** — Sandboxed JS arrow function `(inputs, ctx) => result`. Replaces `expr`, `map`, and `select`. Returning an object exposes its keys as `node.prop`; `.text` returns `result.text` (or `String(result)`).
   ```yaml
   calc_pressures:
     kind: fn
     inputs:
       ftg: tracker:zp:fatigue.prev
       ftg_d: pressure_extract.ftg_delta
     code: "(i, ctx) => ({ fatigue: ctx.clamp(i.ftg + i.ftg_d, 0, 10) })"
   ```
3. **`infer`** — LLM call dispatched via `spindle.generate.raw` against a named `slot` (or the chat's active connection if omitted).
   - `mode: 'text' | 'json'` (default `'text'`).
   - Supports `triggerChance` (`0..1`), `skipValue`, `onError: 'throw' | 'default' | 'mock'`, `fallback`, `mock`, and `parameters` (`temperature`, `max_tokens`, etc.).
   - **Structured JSON path:** Single provider-agnostic path — appends schema instructions to the prompt, passes `response_format: { type: 'json_object' }`, strips markdown fences, `JSON.parse`s, and retries once on parse failure.
   - *Upstream note:* Provider-specific structured-output normalization (Anthropic forced `tool_use` returning `tool_calls[0].args`, Gemini `responseJsonSchema`, OpenAI `strict: true`) should ideally be upstreamed to Lumiverse/Spindle's `generate.raw` rather than reimplemented per plugin.
4. **`messages`** — Assembles the final `LlmMessage[]` prompt for the main turn:
   - `stable_prefix`: static/semi-static system messages before history.
   - `history`: forwards Lumiverse's `__isChatHistory` messages (optional `maxMessages` slice).
   - `volatile_suffix`: dynamic post-history messages (world info, council voices, steering).

### 2.2 Reference Syntax
- `node` or `node.prop` — node in the current module (`ns:node` or `ns:node.prop` for another module).
- `lumi:<name>` — Lumiverse host inputs (`char`, `user`, `description`, `personality`, `scenario`, `persona`, `last_user_message`, `world_info_text`, `history`).
- `tracker:<ns>:<id>.prev` — previous turn's settled value for that tracker (or `tracker.initial` on turn 0).
- `reply.text` — assistant reply text (available in Phase 2).

---

## 3. Turn Lifecycle & Lumiverse Integration

1. **Opt-In Activation:** `spindle.generation.registerInterceptor` matches `presetField: 'dagger.enabled'` and `generationTypes: ['normal', 'regenerate', 'swipe', 'continue']`.
2. **Dry-Run Safety:** Always checks `Boolean(context.dryRun ?? (context as any).isDryRun)`. Dry runs never fire live LLM calls (returning `mock` / `fallback`).
3. **Slim Phase 2 → Turn N+1 Barrier:** Before reading `.prev` trackers in Phase 1, Dagger awaits any in-flight Phase 2 job for the same `chatId` (raced with `context.signal`). This ensures fast CYOA / short turns never read stale trackers.
4. **Phase 1 → Phase 2 Correlation:**
   - Phase 1 evaluates `entry.reply.messages` (and any `pre` trackers) demand-driven with intra-turn Promise deduplication, broadcasting `"Evaluating derivation: ns:node..."` progress to the frontend.
   - `GENERATION_STARTED` binds `{ generationId, chatId, targetMessageId, targetSwipeId }` to the Phase 1 outputs and trace.
   - `GENERATION_ENDED` runs Phase 2 (`post` trackers) reusing Phase 1 outputs, persists `SwipeTrackerSnapshot` (including `trace`) keyed by `swipe_dates[swipeId]`, and notifies the frontend.
5. **Frontend Surface (Minimal Core):**
   - **Preset Editor Tab (`Dagger`):** Enable toggle, YAML editor with live cycle/ref validation, user-local Slot → Connection dropdowns, import/export.
   - **Chat Status Bar:** Live `"Evaluating derivation: ..."` progress during Phase 1.
   - **Read-Only Tracker Footer:** Renders settled tracker pills per message with a `↻` re-run button and a compact hint that manual message edits do not auto-refresh trackers.

---

## 4. Known Limitations (Intentional v2 Cuts)

Documented here so they can be revisited cleanly without changing `schemaVersion: 1`:

1. **No Cross-Swipe Memoization Cache:** Swiping/regenerating re-runs all Phase 1 nodes fresh. For probabilistic voices (`triggerChance`) this is desirable, but expensive deterministic pre-LLM nodes will re-run on every swipe until an opt-in LRU cache is added.
2. **No Hysteresis History Budgeting:** `messages.history` passes `__isChatHistory` through with an optional simple `maxMessages` slice. Once a chat exceeds `maxMessages`, dropping 1 message per turn shifts the prompt prefix and busts provider KV-cache; chunked hysteresis dropping can be added later with zero YAML changes.
3. **No Automatic Stale-Tracker Detection:** Manually editing an assistant message does not re-hash or auto-refresh `post` trackers. Users are informed via a visible hint and can click `↻` on the tracker footer to re-run (or model trackers as `pre`-phase nodes).
4. **No Special `continue` / `GENERATION_STOPPED` Carry-Over:** Aborted generations skip tracker persistence; `continue` evaluates Phase 2 on the saved swipe text as-is.
5. **Single Provider-Agnostic JSON Mode:** `infer` with `mode: 'json'` relies on prompt schema instructions + `json_object` + fence stripping + 1 retry rather than per-provider tool-use/schema branches (tracked for upstream Lumiverse/Spindle).
