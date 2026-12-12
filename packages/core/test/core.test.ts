import { describe, expect, test } from 'bun:test';
import {
  TurnMemoCache,
  evaluateExpr,
  executePhase1,
  executePhase2,
  extractJsonFromText,
  normalizeSchemaForGemini,
  normalizeSchemaForOpenAiStrict,
  parsePresetText,
  renderTemplate,
  validateAgainstJsonSchema,
  validatePresetDocument,
  type InferenceRequest,
  type InferenceResponse,
  type LlmMessage,
  type RuntimeHost,
} from '../src';

const FLAGSHIP_YAML = `
schemaVersion: 1
enabled: true
meta:
  name: "Post-History Draft + Polish"
slots:
  beats:
    tier: fast
    requiresStructuredOutput: true
  drafter:
    tier: fast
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
        reasoning: off
        cache: turn
        inputs:
          last_user: lumi:last_user_message
          prev_mode: tracker:core:scene_mode.prev
          prev_hp: tracker:core:hp.prev
        prompt: "Mode={{prev_mode}} HP={{prev_hp}} User={{last_user}}"
        schema:
          type: object
          additionalProperties: false
          required: [mode, notes]
          properties:
            mode: { type: string, enum: [exploration, social, combat] }
            notes: { type: string }
        mock: { mode: "exploration", notes: "mock-beats" }
      mode_directive:
        kind: map
        input: tracker:core:scene_mode.settled
        outputType: text
        cases:
          combat: "COMBAT_STYLE"
          social: "SOCIAL_STYLE"
        default: "EXPLORE_STYLE"
      draft_prompt:
        kind: messages
        inputs:
          desc: lumi:description
          beats: beats.notes
          dir: mode_directive
        stable_prefix:
          - role: system
            content: "Card: {{desc}}"
        budgeted_history:
          source: lumi:history
          reserveTokens: 100
          chunkDropMessages: 4
        volatile_suffix:
          - role: system
            content: "Beats: {{beats}} | {{dir}}"
      raw_draft:
        kind: inference
        slot: drafter
        mode: text
        reasoning: off
        cache: none
        messages: draft_prompt
        mock: "mock-draft"
      polish_prompt:
        kind: messages
        inputs:
          char: lumi:char
          draft: raw_draft
        stable_prefix:
          - role: system
            content: "Polish for {{char}}"
        budgeted_history:
          source: lumi:history
          reserveTokens: 100
          chunkDropMessages: 4
        volatile_suffix:
          - role: system
            content: "Draft: {{draft}}"
      hp_extract:
        kind: inference
        slot: extractor
        mode: structured
        reasoning: off
        inputs:
          reply: reply.text
          prev_hp: tracker:core:hp.prev
        prompt: "Prev={{prev_hp}} Reply={{reply}}"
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
`;

function makeMockHost(overrides?: Partial<RuntimeHost>): RuntimeHost {
  return {
    async resolveLumiSource(source) {
      switch (source) {
        case 'char':
          return 'Stella';
        case 'user':
          return 'Player';
        case 'description':
          return 'A sharp-tongued operative.';
        case 'last_user_message':
          return 'I kick open the cellar door.';
        case 'history':
          return [
            { role: 'user', content: 'Hello', __isChatHistory: true },
            { role: 'assistant', content: 'Hi there.', __isChatHistory: true },
            { role: 'user', content: 'I kick open the cellar door.', __isChatHistory: true },
          ] satisfies LlmMessage[];
        default:
          return '';
      }
    },
    async resolveMacro(tpl) {
      return `macro:${tpl}`;
    },
    async describeSlot(slot) {
      return { key: `conn:${slot}`, model: `model-${slot}` };
    },
    async runInference(req: InferenceRequest): Promise<InferenceResponse> {
      if (req.nodeFqn === 'core:beats') {
        return { structured: { mode: 'combat', notes: 'Ambush in cellar' }, model: 'qwen-fast' };
      }
      if (req.nodeFqn === 'core:raw_draft') {
        return { text: 'Raw draft with {{user}} literal.', model: 'qwen-draft' };
      }
      if (req.nodeFqn === 'core:hp_extract') {
        return { structured: { delta: -15 }, model: 'qwen-json' };
      }
      return { text: 'ok' };
    },
    ...overrides,
  };
}

describe('YAML 1.2 & validation', () => {
  test('YAML 1.2 Core Schema keeps unquoted `off` as string and validates flagship preset', () => {
    const parsed = parsePresetText(FLAGSHIP_YAML);
    expect(parsed.error).toBeUndefined();
    const res = validatePresetDocument(parsed.document);
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.plan?.cacheWarnings).toEqual([]);
    const beatsNode = res.plan?.nodes.get('core:beats')?.node;
    expect(beatsNode?.kind === 'inference' && beatsNode.reasoning).toBe('off');
  });

  test('rejects Phase 1 reading Phase 2 settled tracker or reply.text', () => {
    const bad = parsePresetText(`
schemaVersion: 1
enabled: true
modules:
  core:
    namespace: core
    trackers:
      hp:
        type: number
        initial: 100
        phase: post
        sink: "calc"
    nodes:
      calc:
        kind: expr
        outputType: number
        inputs: { prev: tracker:core:hp.prev, r: reply.text }
        expr: "empty(r) ? prev : prev - 5"
      prompt:
        kind: messages
        inputs: { bad_hp: tracker:core:hp.settled }
        volatile_suffix:
          - role: system
            content: "HP: {{bad_hp}}"
entry:
  reply:
    messages: core:prompt
  trackers: "*"
`).document;
    const res = validatePresetDocument(bad);
    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'PHASE_VIOLATION')).toBe(true);
  });

  test('rejects reserved namespaces, cycles, and mistyped template inputs', () => {
    const badNs = validatePresetDocument({
      schemaVersion: 1,
      enabled: true,
      modules: { m: { namespace: 'lumi', nodes: {} } },
      entry: { reply: { messages: 'lumi:x' } },
    });
    expect(badNs.diagnostics.some((d) => d.code === 'RESERVED_NAMESPACE')).toBe(true);

    const cyclic = parsePresetText(`
schemaVersion: 1
enabled: true
modules:
  core:
    namespace: core
    nodes:
      a:
        kind: template
        inputs: { x: b }
        template: "{{x}}"
      b:
        kind: template
        inputs: { x: a }
        template: "{{x}}"
      m:
        kind: messages
        inputs: { t: a }
        volatile_suffix:
          - role: system
            content: "{{t}}"
entry:
  reply:
    messages: core:m
`).document;
    const cycRes = validatePresetDocument(cyclic);
    expect(cycRes.ok).toBe(false);
    expect(cycRes.diagnostics.some((d) => d.code === 'CYCLE_DETECTED')).toBe(true);
  });

  test('emits cache-stability lint warning when dynamic tracker feeds stable_prefix', () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
modules:
  core:
    namespace: core
    trackers:
      hp: { type: number, initial: 100, phase: post, sink: "keep" }
    nodes:
      keep:
        kind: expr
        outputType: number
        inputs: { prev: tracker:core:hp.prev }
        expr: "prev"
      p:
        kind: messages
        inputs: { hp: tracker:core:hp.prev }
        stable_prefix:
          - role: system
            content: "HP={{hp}}"
entry:
  reply:
    messages: core:p
`).document;
    const res = validatePresetDocument(doc);
    expect(res.ok).toBe(true);
    expect(res.diagnostics.some((d) => d.code === 'CACHE_DYNAMIC_PREFIX')).toBe(true);
  });
});

describe('Safe AST expression evaluator', () => {
  test('supports arithmetic, clamp, collections, empty(0)===false, and deterministic RNG', () => {
    expect(evaluateExpr('clamp(prev + delta, 0, 100)', { env: { prev: 10, delta: -25 } })).toBe(0);
    expect(evaluateExpr('empty(0)', { env: {} })).toBe(false);
    expect(evaluateExpr('empty(false)', { env: {} })).toBe(false);
    expect(evaluateExpr('empty("")', { env: {} })).toBe(true);
    expect(evaluateExpr('empty([])', { env: {} })).toBe(true);
    expect(
      evaluateExpr('unique(append(remove(inv, "Torch"), "Key"))', {
        env: { inv: ['Torch', 'Key', 'Map'] },
      }),
    ).toEqual(['Key', 'Map']);
    expect(evaluateExpr('join(compact(["a", "", "b"]), " | ")', { env: {} })).toBe('a | b');
    expect(evaluateExpr('join(["a", "", "b"], "|")', { env: {} })).toBe('a||b');
    expect(evaluateExpr('obj.missing ?? "fallback"', { env: { obj: {} } })).toBe('fallback');
    expect(() => evaluateExpr('10 / 0', { env: {} })).toThrow('Division by zero');

    const r1 = evaluateExpr('rand("voice_a")', { env: {}, rngSeed: 'seed-1' });
    const r2 = evaluateExpr('rand("voice_a")', { env: {}, rngSeed: 'seed-1' });
    const r3 = evaluateExpr('rand("voice_b")', { env: {}, rngSeed: 'seed-1' });
    expect(r1).toBe(r2);
    expect(r1).not.toBe(r3);
  });

  test('template rendering never re-expands interpolated {{...}} values', () => {
    const out = renderTemplate('Draft: {{draft}} / Literal: \\{{keep}}', {
      draft: 'Hello {{user}} and {{setvar::hp::999}}',
      user: 'SHOULD_NOT_EXPAND',
    });
    expect(out).toBe('Draft: Hello {{user}} and {{setvar::hp::999}} / Literal: {{keep}}');
  });
});

describe('Lazy DAG executor (Phase 1, Phase 2, caching, triggerChance, dryRun)', () => {
  test('runs flagship Phase 1 -> Phase 2 pipeline and persists settled trackers', async () => {
    const plan = validatePresetDocument(parsePresetText(FLAGSHIP_YAML).document).plan!;
    const calls: string[] = [];
    const host = makeMockHost({
      async runInference(req) {
        calls.push(req.nodeFqn);
        return makeMockHost().runInference(req);
      },
    });

    const p1 = await executePhase1(plan, {
      chatId: 'chat-1',
      presetHash: 'ph-1',
      parentMessageId: 'm-1',
      parentSwipeKey: '1000',
      parentContentHash: 'h-1',
      isDryRun: false,
      prevTrackers: { 'core:scene_mode': 'exploration', 'core:hp': 100 },
      host,
    });

    expect(p1.preTrackerValues['core:scene_mode']).toBe('combat');
    expect(p1.messages.at(-1)?.content).toContain('Raw draft with {{user}} literal.');
    expect(calls).toEqual(['core:beats', 'core:raw_draft']);

    const p2 = await executePhase2(plan, {
      chatId: 'chat-1',
      replyText: 'A blade slices across your shoulder.',
      prevTrackers: { 'core:scene_mode': 'exploration', 'core:hp': 100 },
      phase1PreValues: p1.preTrackerValues,
      phase1NodeOutputs: p1.nodeOutputs,
      host,
    });

    expect(p2.status).toBe('settled');
    expect(p2.values['core:scene_mode']).toBe('combat');
    expect(p2.values['core:hp']).toBe(85);
    expect(calls).toEqual(['core:beats', 'core:raw_draft', 'core:hp_extract']);
  });

  test('lazy select never executes untaken branches & triggerChance skips LLM calls', async () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
slots:
  fast: { tier: fast }
modules:
  core:
    namespace: core
    nodes:
      branch_a:
        kind: inference
        slot: fast
        mode: text
        prompt: "A"
      branch_b:
        kind: inference
        slot: fast
        mode: text
        prompt: "B"
      never_voice:
        kind: inference
        slot: fast
        mode: text
        triggerChance: 0
        skipValue: ""
        prompt: "Should never run"
      always_voice:
        kind: inference
        slot: fast
        mode: text
        triggerChance: 1
        prompt: "Always runs"
      mode:
        kind: expr
        outputType: text
        expr: "'a'"
      chosen:
        kind: select
        on: mode
        outputType: text
        cases:
          a: branch_a
          b: branch_b
        default: branch_b
      prompt:
        kind: messages
        inputs: { c: chosen, nv: never_voice, av: always_voice }
        volatile_suffix:
          - role: system
            content: "{{c}}|{{nv}}|{{av}}"
entry:
  reply:
    messages: core:prompt
`).document;

    const plan = validatePresetDocument(doc).plan!;
    const called: string[] = [];
    const host = makeMockHost({
      async runInference(req) {
        called.push(req.nodeFqn);
        return { text: `out:${req.nodeFqn}` };
      },
    });

    const p1 = await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm1',
      parentSwipeKey: '1',
      parentContentHash: 'h1',
      isDryRun: false,
      prevTrackers: {},
      host,
    });

    expect(called).toContain('core:branch_a');
    expect(called).toContain('core:always_voice');
    expect(called).not.toContain('core:branch_b');
    expect(called).not.toContain('core:never_voice');
    expect(p1.messages[0]?.content).toBe('out:core:branch_a||out:core:always_voice');
  });

  test('intra-turn dedup runs cache:none once per turn, while TurnMemoCache reuses cache:turn across swipes', async () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
slots:
  fast: { tier: fast }
modules:
  core:
    namespace: core
    nodes:
      cached_node:
        kind: inference
        slot: fast
        mode: text
        cache: turn
        prompt: "cached"
      uncached_node:
        kind: inference
        slot: fast
        mode: text
        cache: none
        prompt: "uncached"
      dup1:
        kind: template
        inputs: { u: uncached_node }
        template: "1:{{u}}"
      dup2:
        kind: template
        inputs: { u: uncached_node }
        template: "2:{{u}}"
      prompt:
        kind: messages
        inputs: { c: cached_node, a: dup1, b: dup2 }
        volatile_suffix:
          - role: system
            content: "{{c}} {{a}} {{b}}"
entry:
  reply:
    messages: core:prompt
`).document;

    const plan = validatePresetDocument(doc).plan!;
    const memo = new TurnMemoCache();
    let cachedCalls = 0;
    let uncachedCalls = 0;
    const host = makeMockHost({
      async runInference(req) {
        if (req.nodeFqn === 'core:cached_node') {
          cachedCalls++;
          return { text: `C${cachedCalls}` };
        }
        uncachedCalls++;
        return { text: `U${uncachedCalls}` };
      },
    });

    const p1a = await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm1',
      parentSwipeKey: '1',
      parentContentHash: 'h1',
      isDryRun: false,
      prevTrackers: {},
      memoCache: memo,
      host,
    });
    expect(cachedCalls).toBe(1);
    expect(uncachedCalls).toBe(1); // deduplicated across dup1 & dup2!
    expect(p1a.messages[0]?.content).toBe('C1 1:U1 2:U1');

    // Second swipe with same parent content: cached_node hits LRU, uncached_node re-runs once
    const p1b = await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm1',
      parentSwipeKey: '1',
      parentContentHash: 'h1',
      swipeNonce: 'swipe-2',
      isDryRun: false,
      prevTrackers: {},
      memoCache: memo,
      host,
    });
    expect(cachedCalls).toBe(1);
    expect(uncachedCalls).toBe(2);
    expect(p1b.messages[0]?.content).toBe('C1 1:U2 2:U2');

    // Dry run never calls paid inference
    const p1Dry = await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm2',
      parentSwipeKey: '2',
      parentContentHash: 'h2',
      isDryRun: true,
      prevTrackers: {},
      memoCache: memo,
      host,
    });
    expect(cachedCalls).toBe(1);
    expect(uncachedCalls).toBe(2);
    expect(p1Dry.hadMockedInference).toBe(true);
    expect(p1Dry.breakdownHints[0]?.name).toContain('[estimated]');
  });

  test('Phase 2 partial failure persists successful trackers and carries forward failed ones', async () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
slots:
  ext: { tier: structured }
modules:
  core:
    namespace: core
    trackers:
      ok_t: { type: number, initial: 10, phase: post, sink: "good" }
      bad_t: { type: text, initial: "safe", phase: post, sink: "broken" }
    nodes:
      good:
        kind: expr
        outputType: number
        inputs: { prev: tracker:core:ok_t.prev }
        expr: "prev + 5"
      broken:
        kind: inference
        slot: ext
        mode: text
        prompt: "fail"
      p:
        kind: messages
        volatile_suffix: [{ role: system, content: "hi" }]
entry:
  reply: { messages: core:p }
  trackers: "*"
`).document;
    const plan = validatePresetDocument(doc).plan!;
    const host = makeMockHost({
      async runInference() {
        throw new Error('429 rate limited');
      },
    });
    const res = await executePhase2(plan, {
      chatId: 'c1',
      replyText: 'hello',
      prevTrackers: { 'core:ok_t': 10, 'core:bad_t': 'previous_val' },
      host,
    });
    expect(res.status).toBe('partial');
    expect(res.values['core:ok_t']).toBe(15);
    expect(res.values['core:bad_t']).toBe('previous_val');
    expect(res.errors['core:bad_t']?.message).toContain('429');
  });

  test('hysteresis history budgeting drops chunks instead of single turns', async () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
modules:
  core:
    namespace: core
    nodes:
      p:
        kind: messages
        budgeted_history:
          source: lumi:history
          maxTokens: 25
          chunkDropMessages: 4
entry:
  reply: { messages: core:p }
`).document;
    const plan = validatePresetDocument(doc).plan!;
    const hist: LlmMessage[] = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${i}`,
      __isChatHistory: true,
    }));
    const host = makeMockHost({
      async resolveLumiSource() {
        return hist;
      },
      async countTokens(msgs) {
        return msgs.length * 5; // 5 tokens per message -> max 5 fit -> drop 5 -> snapped to chunk 4*2 = 8 -> keeps 2 newest
      },
    });
    const res = await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm1',
      parentSwipeKey: '1',
      parentContentHash: 'h1',
      isDryRun: false,
      prevTrackers: {},
      host,
    });
    expect(res.messages.map((m) => m.content)).toEqual(['msg-8', 'msg-9']);
  });
});

describe('JSON Schema validator & provider normalizers', () => {
  test('validates schemas, normalizes OpenAI strict & Gemini, and parses fenced JSON', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        mode: { type: 'string' as const, enum: ['a', 'b'] },
        count: { type: 'integer' as const },
      },
      required: ['mode'],
    };
    expect(validateAgainstJsonSchema({ mode: 'a', count: 3 }, schema)).toEqual([]);
    expect(validateAgainstJsonSchema({ mode: 'c', count: 3.5 }, schema).length).toBe(2);

    const oai = normalizeSchemaForOpenAiStrict(schema);
    expect(oai.additionalProperties).toBe(false);
    expect(oai.required).toEqual(['mode', 'count']);

    const gem = normalizeSchemaForGemini({ ...schema, additionalProperties: false });
    expect('additionalProperties' in gem).toBe(false);

    expect(extractJsonFromText('```json\n{"mode":"a"}\n```')).toEqual({ mode: 'a' });
  });
});

describe('Opus review regression coverage', () => {
  test('malformed structures return diagnostics without throwing', () => {
    const cases: unknown[] = [
      {
        schemaVersion: 1,
        enabled: true,
        slots: { s: null },
        modules: { c: { namespace: 'c', nodes: { m: { kind: 'messages', stable_prefix: 'oops' } } } },
        entry: { reply: { messages: 'c:m' } },
      },
      {
        schemaVersion: 1,
        enabled: true,
        modules: { c: { namespace: 'c', nodes: { m: { kind: 'messages', stable_prefix: [null] } } } },
        entry: { reply: { messages: 'c:m' } },
      },
      {
        schemaVersion: 1,
        enabled: true,
        slots: { fast: { tier: 'fast' } },
        modules: {
          c: {
            namespace: 'c',
            nodes: {
              inf: {
                kind: 'inference',
                slot: 'fast',
                mode: 'structured',
                prompt: 'hi',
                schema: { type: 'object', properties: { p: null, raw: { type: 'string' }, bad: { type: 'strin' } } },
              },
              ex: { kind: 'expr', outputs: { x: null } },
            },
          },
        },
        entry: { reply: { messages: 'c:inf' } },
      },
    ];
    for (const c of cases) {
      const res = validatePresetDocument(c);
      expect(res.ok).toBe(false);
      expect(res.diagnostics.length).toBeGreaterThan(0);
    }
  });

  test('rejects reserved schema property `raw`, mistyped fallback/skipValue, and undeclared slots', () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
modules:
  core:
    namespace: core
    nodes:
      a:
        kind: inference
        slot: undeclared_slot
        mode: structured
        prompt: "hi"
        schema:
          type: object
          properties:
            raw: { type: string }
      b:
        kind: expr
        outputType: number
        expr: "1"
        fallback: "not-a-number"
        skipValue: [1]
      p:
        kind: messages
        volatile_suffix: [{ role: system, content: "hi" }]
entry:
  reply: { messages: core:p }
`).document;
    const res = validatePresetDocument(doc);
    expect(res.ok).toBe(false);
    const codes = new Set(res.diagnostics.map((d) => d.code));
    expect(codes.has('UNKNOWN_SLOT')).toBe(true);
    expect(codes.has('RESERVED_SCHEMA_PROPERTY')).toBe(true);
    expect(codes.has('INVALID_FALLBACK')).toBe(true);
    expect(codes.has('INVALID_SKIP_VALUE')).toBe(true);
  });

  test('abort is never swallowed by onError: mock', async () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
slots: { fast: { tier: fast } }
modules:
  core:
    namespace: core
    nodes:
      n:
        kind: inference
        slot: fast
        mode: text
        onError: mock
        mock: "should-not-recover"
        prompt: "hi"
      p:
        kind: messages
        inputs: { n: n }
        volatile_suffix: [{ role: system, content: "{{n}}" }]
entry:
  reply: { messages: core:p }
`).document;
    const plan = validatePresetDocument(doc).plan!;
    const ac = new AbortController();
    const host = makeMockHost({
      async runInference(req) {
        ac.abort(new Error('User clicked stop'));
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    await expect(
      executePhase1(plan, {
        chatId: 'c1',
        presetHash: 'p1',
        parentMessageId: 'm1',
        parentSwipeKey: '1',
        parentContentHash: 'h1',
        isDryRun: false,
        prevTrackers: {},
        host,
        signal: ac.signal,
      }),
    ).rejects.toThrow();
  });

  test('committing macros are never memoized across swipes & Phase 2 honors onError + per-turn RNG seed', async () => {
    const doc = parsePresetText(`
schemaVersion: 1
enabled: true
slots: { fast: { tier: fast } }
modules:
  core:
    namespace: core
    trackers:
      t_recover: { type: text, initial: "init", phase: post, sink: "failing_p2" }
      t_roll: { type: number, initial: 0, phase: post, sink: "roll_p2" }
    nodes:
      m_commit:
        kind: macro
        template: "{{setvar::counter::1}}"
        commit: true
      p:
        kind: messages
        inputs: { mc: m_commit }
        volatile_suffix: [{ role: system, content: "x{{mc}}" }]
      failing_p2:
        kind: inference
        slot: fast
        mode: text
        onError: default
        fallback: "recovered_p2"
        prompt: "fail"
      roll_p2:
        kind: expr
        outputType: number
        expr: "rand('p2')"
entry:
  reply: { messages: core:p }
  trackers: "*"
`).document;
    const plan = validatePresetDocument(doc).plan!;
    const memo = new TurnMemoCache();
    let macroCalls = 0;
    const host = makeMockHost({
      async resolveMacro(_tpl, commit) {
        if (commit) macroCalls++;
        return '';
      },
      async runInference() {
        throw new Error('boom');
      },
    });

    await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm1',
      parentSwipeKey: '1',
      parentContentHash: 'h1',
      isDryRun: false,
      prevTrackers: {},
      memoCache: memo,
      host,
    });
    await executePhase1(plan, {
      chatId: 'c1',
      presetHash: 'p1',
      parentMessageId: 'm1',
      parentSwipeKey: '1',
      parentContentHash: 'h1',
      isDryRun: false,
      prevTrackers: {},
      memoCache: memo,
      host,
    });
    expect(macroCalls).toBe(2);

    const p2a = await executePhase2(plan, {
      chatId: 'c1',
      messageId: 'm-10',
      swipeKey: '100',
      replyText: 'hi',
      prevTrackers: {},
      host,
    });
    const p2b = await executePhase2(plan, {
      chatId: 'c1',
      messageId: 'm-11',
      swipeKey: '200',
      replyText: 'hi',
      prevTrackers: {},
      host,
    });
    expect(p2a.status).toBe('settled');
    expect(p2a.values['core:t_recover']).toBe('recovered_p2');
    expect(p2a.values['core:t_roll']).not.toBe(p2b.values['core:t_roll']);
  });

  test('expression depth & token cap rejects pathological chains while allowing normal nesting', () => {
    const deepParens = '('.repeat(18) + '1' + ')'.repeat(18);
    expect(evaluateExpr(deepParens, { env: {} })).toBe(1);

    const deepAdd = Array.from({ length: 40 }, () => '1').join(' + ');
    expect(() => evaluateExpr(deepAdd, { env: {} })).toThrow(/depth/i);
  });
});
