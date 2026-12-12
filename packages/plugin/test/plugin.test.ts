import { describe, expect, test } from 'bun:test';
import { hashString, parsePresetText, type DaggerPresetDocument } from '@dagger/core';
import type {
  ChatGetMessageDTO,
  ConnectionProfileDTO,
  InterceptorContextDTO,
  InterceptorHandler,
  InterceptorRegistrationOptions,
  LlmMessageDTO,
  SpindleAPI,
} from 'lumiverse-spindle-types';
import { createDaggerBackend } from '../src/backend-runtime';

const TEST_YAML = `
schemaVersion: 1
enabled: true
slots:
  fast: { tier: fast }
  ext: { tier: structured }
modules:
  core:
    namespace: core
    trackers:
      mode:
        type: text
        initial: "calm"
        phase: pre
        sink: "classify.mode"
      hp:
        type: number
        initial: 100
        phase: post
        sink: "hp_calc"
    nodes:
      classify:
        kind: inference
        slot: fast
        mode: structured
        reasoning: off
        inputs: { prev: tracker:core:mode.prev }
        prompt: "prev={{prev}}"
        schema:
          type: object
          additionalProperties: false
          required: [mode]
          properties:
            mode: { type: string }
        mock: { mode: "calm" }
      prompt:
        kind: messages
        inputs: { m: tracker:core:mode.settled }
        budgeted_history: { source: lumi:history }
        volatile_suffix:
          - role: system
            content: "Mode={{m}}"
      hp_ext:
        kind: inference
        slot: ext
        mode: structured
        reasoning: off
        inputs: { r: reply.text }
        prompt: "reply={{r}}"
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
        inputs: { prev: tracker:core:hp.prev, d: hp_ext.delta }
        expr: "clamp(prev + d, 0, 100)"
entry:
  reply: { messages: core:prompt }
  trackers: "*"
`;

function createMockSpindle(opts?: {
  provider?: string;
  rawHandler?: (req: Record<string, unknown>) => Promise<unknown>;
}) {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  let interceptorHandler: InterceptorHandler | undefined;
  let interceptorOptions: InterceptorRegistrationOptions | undefined;
  const userStore = new Map<string, unknown>();
  const uiMessages: unknown[] = [];

  const messages: ChatGetMessageDTO[] = [
    {
      id: 'msg-u1',
      index_in_chat: 0,
      role: 'user',
      content: 'Open the vault',
      swipe_id: 0,
      swipes: ['Open the vault'],
      swipe_dates: [1700000001],
      hidden: false,
      metadata: {},
      extra: {},
    } as unknown as ChatGetMessageDTO,
    {
      id: 'msg-a1',
      index_in_chat: 1,
      role: 'assistant',
      content: '',
      swipe_id: 0,
      swipes: [''],
      swipe_dates: [1700000002],
      hidden: false,
      metadata: { sibling_ext: { keepMe: true } },
      extra: {},
    } as unknown as ChatGetMessageDTO,
  ];

  const connections: ConnectionProfileDTO[] = [
    {
      id: 'conn-1',
      name: 'Main',
      provider: opts?.provider ?? 'anthropic',
      api_url: 'https://api.example.com',
      model: 'claude-sonnet',
      is_default: true,
      has_api_key: true,
    } as unknown as ConnectionProfileDTO,
  ];

  const spindle = {
    on(event: string, cb: (payload: any) => void) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    registerInterceptor(handler: InterceptorHandler, options?: InterceptorRegistrationOptions) {
      interceptorHandler = handler;
      interceptorOptions = options;
      return () => {
        interceptorHandler = undefined;
      };
    },
    sendToFrontend(msg: unknown) {
      uiMessages.push(msg);
    },
    onFrontendMessage() {
      return () => {};
    },
    userStorage: {
      async getJson(path: string) {
        return userStore.get(path) ?? null;
      },
      async setJson(path: string, value: unknown) {
        userStore.set(path, value);
      },
    },
    connections: {
      async list() {
        return connections;
      },
      async get(id: string) {
        return connections.find((c) => c.id === id) ?? null;
      },
    },
    presets: {
      async get() {
        return null;
      },
      async getActive() {
        return null;
      },
    },
    macros: {
      async resolve(tpl: string) {
        return { text: tpl, diagnostics: [] };
      },
    },
    tokens: {
      async countMessages(msgs: Array<{ content: string | unknown }>) {
        return { tokens: msgs.length * 10, approximate: false };
      },
    },
    chats: {
      async getMemories() {
        return [];
      },
    },
    chat: {
      async getMessages() {
        return messages.map((m) => ({ ...m }));
      },
      async updateMessage(_chatId: string, messageId: string, patch: { metadata?: Record<string, unknown> }) {
        const target = messages.find((m) => m.id === messageId);
        if (target && patch.metadata) {
          target.metadata = patch.metadata;
        }
      },
    },
    generate: {
      async raw(req: Record<string, unknown>) {
        if (opts?.rawHandler) return opts.rawHandler(req);
        const toolName = (req.tools as Array<{ name: string }> | undefined)?.[0]?.name;
        const text = JSON.stringify(req.messages);
        if (toolName === 'dagger_output') {
          // Simulate Anthropic forced tool_use returning empty content + args in tool_calls[0]
          if (text.includes('prev=')) {
            return { content: '', finish_reason: 'tool_use', tool_calls: [{ name: 'dagger_output', args: { mode: 'tense' }, call_id: 'tc1' }] };
          }
          return { content: '', finish_reason: 'tool_use', tool_calls: [{ name: 'dagger_output', args: { delta: -20 }, call_id: 'tc2' }] };
        }
        return { content: '{"mode":"tense"}', finish_reason: 'stop' };
      },
    },
    toast: {
      info() {},
      success() {},
      warning() {},
      error() {},
    },
    files: {
      async create() {
        return { fileId: 'f1' };
      },
      async writeChunk() {},
      async finish() {},
    },
  } as unknown as SpindleAPI;

  return {
    spindle,
    messages,
    uiMessages,
    emit(event: string, payload: unknown) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
    getInterceptor: () => ({ handler: interceptorHandler!, options: interceptorOptions! }),
  };
}

describe('Spindle backend lifecycle & provider adapter', () => {
  test('registers with generationTypes guard, handles Anthropic tool_calls structured output, correlates Phase 1 -> Phase 2, and preserves sibling metadata', async () => {
    const mock = createMockSpindle({ provider: 'anthropic' });
    const handle = createDaggerBackend(mock.spindle);
    const { handler, options } = mock.getInterceptor();

    expect(options.required).toBe(true);
    expect(options.match?.generationTypes).toEqual(['normal', 'regenerate', 'swipe', 'continue']);

    const doc = parsePresetText(TEST_YAML).document as DaggerPresetDocument;

    // 1. Host fires GENERATION_STARTED
    mock.emit('GENERATION_STARTED', {
      generationId: 'gen-1',
      chatId: 'chat-1',
      targetMessageId: 'msg-a1',
      targetSwipeId: 0,
      generationType: 'normal',
    });

    // 2. Host invokes interceptor
    const ctx = {
      userId: 'u1',
      chatId: 'chat-1',
      generationId: 'gen-1',
      generationType: 'normal',
      isDryRun: false,
      presetId: 'preset-1',
      presetMetadata: doc,
      personaId: null,
      characterId: null,
      personaAddonStates: {},
      excludeMessageId: 'msg-a1',
      mainDispatch: { source: 'main', descriptor: { connectionId: 'conn-1', model: 'claude-sonnet' }, connectionDispatchRevision: '1', dispatchKind: 'concrete' },
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO;

    const incoming: LlmMessageDTO[] = [
      { role: 'user', content: 'Open the vault', __isChatHistory: true },
    ];
    const result = (await handler(incoming, ctx)) as { messages: LlmMessageDTO[] };
    expect(result.messages.at(-1)?.content).toBe('Mode=tense');

    // 3. Host finishes streaming reply and emits GENERATION_ENDED
    mock.messages[1]!.content = 'A dart grazes your arm.';
    mock.messages[1]!.swipes = ['A dart grazes your arm.'];
    mock.emit('GENERATION_ENDED', {
      generationId: 'gen-1',
      chatId: 'chat-1',
      messageId: 'msg-a1',
      content: 'A dart grazes your arm.',
      generationType: 'normal',
    });

    // Wait briefly for async Phase 2 write
    await new Promise((r) => setTimeout(r, 40));

    const meta = mock.messages[1]!.metadata as Record<string, any>;
    expect(meta.sibling_ext).toEqual({ keepMe: true });
    const snap = meta.dagger.bySwipeDate['1700000002'];
    expect(snap.status).toBe('settled');
    expect(snap.values['core:mode']).toBe('tense');
    expect(snap.values['core:hp']).toBe(80);
    expect(snap.contentHash).toBe(hashString('A dart grazes your arm.'));
    expect(snap.parentRef).toEqual({ messageId: 'msg-u1', swipeKey: '1700000001' });

    handle.dispose();
  });

  test('guards legacy context.dryRun === true without calling paid inference', async () => {
    let rawCalled = 0;
    const mock = createMockSpindle({
      provider: 'openai',
      async rawHandler() {
        rawCalled++;
        return { content: '{}', finish_reason: 'stop' };
      },
    });
    const handle = createDaggerBackend(mock.spindle);
    const { handler } = mock.getInterceptor();
    const doc = parsePresetText(TEST_YAML).document as DaggerPresetDocument;

    const ctx = {
      userId: 'u1',
      chatId: 'chat-1',
      generationId: 'gen-dry',
      generationType: 'normal',
      dryRun: true, // Legacy host field name!
      isDryRun: false,
      presetId: 'preset-1',
      presetMetadata: doc,
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO;

    const res = (await handler([], ctx)) as { breakdown?: Array<{ name?: string }> };
    expect(rawCalled).toBe(0);
    expect(res.breakdown?.[0]?.name).toContain('[estimated]');
    handle.dispose();
  });

  test('GENERATION_STOPPED preserves Phase 1 pre-tracker values with status: stopped', async () => {
    const mock = createMockSpindle({ provider: 'anthropic' });
    const handle = createDaggerBackend(mock.spindle);
    const { handler } = mock.getInterceptor();
    const doc = parsePresetText(TEST_YAML).document as DaggerPresetDocument;

    mock.emit('GENERATION_STARTED', {
      generationId: 'gen-stop',
      chatId: 'chat-1',
      targetMessageId: 'msg-a1',
      targetSwipeId: 0,
    });

    await handler([], {
      userId: 'u1',
      chatId: 'chat-1',
      generationId: 'gen-stop',
      generationType: 'normal',
      isDryRun: false,
      presetId: 'preset-1',
      presetMetadata: doc,
      excludeMessageId: 'msg-a1',
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO);

    mock.emit('GENERATION_STOPPED', {
      generationId: 'gen-stop',
      chatId: 'chat-1',
      content: 'Truncated partial reply...',
    });

    await new Promise((r) => setTimeout(r, 40));

    const snap = (mock.messages[1]!.metadata as any).dagger.bySwipeDate['1700000002'];
    expect(snap.status).toBe('stopped');
    expect(snap.values['core:mode']).toBe('tense'); // Phase 1 settled value preserved!
    expect(snap.values['core:hp']).toBe(100); // Post tracker carried forward .prev!
    handle.dispose();
  });

  test('Turn N+1 barrier waits for in-flight Turn N Phase 2 even when chat ends on new user + staged assistant placeholder', async () => {
    let phase2DelayMs = 60;
    let seenPrevModeInTurn2 = '';
    const mock = createMockSpindle({
      provider: 'anthropic',
      async rawHandler(req) {
        const text = JSON.stringify(req.messages);
        if (text.includes('prev=')) {
          seenPrevModeInTurn2 = text;
          return { content: '', finish_reason: 'tool_use', tool_calls: [{ name: 'dagger_output', args: { mode: 'alert' }, call_id: 'tc1' }] };
        }
        // Phase 2 extractor (delayed!)
        await new Promise((r) => setTimeout(r, phase2DelayMs));
        return { content: '', finish_reason: 'tool_use', tool_calls: [{ name: 'dagger_output', args: { delta: -25 }, call_id: 'tc2' }] };
      },
    });
    const handle = createDaggerBackend(mock.spindle);
    const { handler } = mock.getInterceptor();
    const doc = parsePresetText(TEST_YAML).document as DaggerPresetDocument;

    // Turn 1
    mock.emit('GENERATION_STARTED', { generationId: 'g1', chatId: 'chat-1', targetMessageId: 'msg-a1', targetSwipeId: 0 });
    await handler([], {
      userId: 'u1', chatId: 'chat-1', generationId: 'g1', generationType: 'normal',
      isDryRun: false, presetId: 'p1', presetMetadata: doc, excludeMessageId: 'msg-a1',
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO);
    mock.messages[1]!.content = 'Turn 1 hit!';
    mock.messages[1]!.swipes = ['Turn 1 hit!'];
    mock.emit('GENERATION_ENDED', { generationId: 'g1', chatId: 'chat-1', messageId: 'msg-a1', content: 'Turn 1 hit!' });

    // Immediately append Turn 2 user message + staged empty assistant placeholder BEFORE Turn 1 Phase 2 finishes!
    mock.messages.push(
      {
        id: 'msg-u2', index_in_chat: 2, role: 'user', is_user: true, content: 'Counterattack!',
        swipe_id: 0, swipes: ['Counterattack!'], swipe_dates: [1700000010], hidden: false, metadata: {}, extra: {},
      } as unknown as ChatGetMessageDTO,
      {
        id: 'msg-a2', index_in_chat: 3, role: 'assistant', is_user: false, content: '',
        swipe_id: 0, swipes: [''], swipe_dates: [1700000011], hidden: false, metadata: {}, extra: {},
      } as unknown as ChatGetMessageDTO,
    );

    mock.emit('GENERATION_STARTED', { generationId: 'g2', chatId: 'chat-1', targetMessageId: 'msg-a2', targetSwipeId: 0 });
    await handler([], {
      userId: 'u1', chatId: 'chat-1', generationId: 'g2', generationType: 'normal',
      isDryRun: false, presetId: 'p1', presetMetadata: doc,
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO);

    // Turn 2 waited for Turn 1 Phase 2 -> sees Turn 1's settled mode='alert' (NOT initial 'calm')!
    expect(seenPrevModeInTurn2).toContain('prev=alert');
    expect((mock.messages[1]!.metadata as any).dagger.bySwipeDate['1700000002'].values['core:hp']).toBe(75);
    handle.dispose();
  });

  test('continue preserves preValues, reads full saved swipe text (not suffix), and avoids double-applying deltas', async () => {
    let seenReplyInPhase2 = '';
    const mock = createMockSpindle({
      provider: 'anthropic',
      async rawHandler(req) {
        const text = JSON.stringify(req.messages);
        if (text.includes('prev=')) {
          return { content: '', finish_reason: 'tool_use', tool_calls: [{ name: 'dagger_output', args: { mode: 'tense' }, call_id: 'tc1' }] };
        }
        seenReplyInPhase2 = text;
        return { content: '', finish_reason: 'tool_use', tool_calls: [{ name: 'dagger_output', args: { delta: -10 }, call_id: 'tc2' }] };
      },
    });
    const handle = createDaggerBackend(mock.spindle);
    const { handler } = mock.getInterceptor();
    const doc = parsePresetText(TEST_YAML).document as DaggerPresetDocument;

    // Initial turn settles mode='tense', hp=90
    mock.emit('GENERATION_STARTED', { generationId: 'g1', chatId: 'chat-1', targetMessageId: 'msg-a1', targetSwipeId: 0 });
    await handler([], {
      userId: 'u1', chatId: 'chat-1', generationId: 'g1', generationType: 'normal',
      isDryRun: false, presetId: 'p1', presetMetadata: doc, excludeMessageId: 'msg-a1',
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO);
    mock.messages[1]!.content = 'First half.';
    mock.messages[1]!.swipes = ['First half.'];
    mock.emit('GENERATION_ENDED', { generationId: 'g1', chatId: 'chat-1', messageId: 'msg-a1', content: 'First half.' });
    await new Promise((r) => setTimeout(r, 30));

    // Continue on same message/swipe: host saves full combined text, emits only suffix in payload.content
    mock.emit('GENERATION_STARTED', { generationId: 'g-cont', chatId: 'chat-1', targetMessageId: 'msg-a1', targetSwipeId: 0, generationType: 'continue' });
    await handler([{ role: 'assistant', content: 'First half.', partial: true }], {
      userId: 'u1', chatId: 'chat-1', generationId: 'g-cont', generationType: 'continue',
      isDryRun: false, presetId: 'p1', presetMetadata: doc, excludeMessageId: 'msg-a1',
      signal: new AbortController().signal,
    } as unknown as InterceptorContextDTO);

    mock.messages[1]!.content = 'First half. Second half.';
    mock.messages[1]!.swipes = ['First half. Second half.'];
    mock.emit('GENERATION_ENDED', { generationId: 'g-cont', chatId: 'chat-1', messageId: 'msg-a1', content: ' Second half.', generationType: 'continue' });
    await new Promise((r) => setTimeout(r, 30));

    expect(seenReplyInPhase2).toContain('First half. Second half.');
    const snap = (mock.messages[1]!.metadata as any).dagger.bySwipeDate['1700000002'];
    expect(snap.values['core:mode']).toBe('tense'); // Preserved!
    expect(snap.values['core:hp']).toBe(90); // Still 100 - 10 = 90 (NOT double-applied to 80!)
    expect(snap.contentHash).toBe(hashString('First half. Second half.')); // Not stale!
    handle.dispose();
  });

  test('MESSAGE_EDITED ({ chatId, message }) pushes isStale: true and swipe_dates collisions disambiguate cleanly', async () => {
    const { getSwipeKey } = await import('../src/tracker-store');
    const dupMsg = {
      id: 'm-dup', swipe_id: 1, swipes: ['a', 'b', 'c'], swipe_dates: [1700000002, 1700000002, 1700000005],
    } as unknown as ChatGetMessageDTO;
    expect(getSwipeKey(dupMsg, 0)).toBe('1700000002');
    expect(getSwipeKey(dupMsg, 1)).toBe('1700000002#1');
    expect(getSwipeKey(dupMsg, 2)).toBe('1700000005');

    const mock = createMockSpindle({ provider: 'anthropic' });
    const handle = createDaggerBackend(mock.spindle);
    mock.messages[1]!.content = 'Edited text by user';
    mock.messages[1]!.swipes = ['Edited text by user'];
    mock.messages[1]!.metadata = {
      dagger: {
        schemaVersion: 1,
        bySwipeDate: {
          '1700000002': {
            status: 'settled',
            values: { 'core:hp': 80 },
            contentHash: hashString('Original text'),
            updatedAt: new Date().toISOString(),
          },
        },
      },
    };
    mock.emit('MESSAGE_EDITED', { chatId: 'chat-1', message: mock.messages[1] });
    const staleEvent = mock.uiMessages.find(
      (m: any) => m.type === 'dagger:trackers_updated' && m.messageId === 'msg-a1',
    ) as any;
    expect(staleEvent?.summary?.isStale).toBe(true);
    handle.dispose();
  });
});
