import type {
  ChatGetMessageDTO,
  InterceptorContextDTO,
  LlmMessageDTO,
  SpindleAPI,
} from 'lumiverse-spindle-types';
import { evaluateTargets, type InferRequest, type LumiInputs } from './engine';
import { findPrevTrackerValues, getActiveSwipeSnapshot, getSwipeDateKey, readDaggerMeta } from './trackers';
import type {
  DaggerPreset,
  LlmMessage,
  MessageDaggerMetadata,
  SlotBinding,
  SwipeTrackerSnapshot,
  TurnTrace,
} from './types';
import { indexPreset, parseRef, validatePreset } from './validate';

interface Phase1Record {
  preset: DaggerPreset;
  userId: string;
  chatId: string;
  lumi: LumiInputs;
  prevTrackers: Record<string, unknown>;
  outputs: Map<string, unknown>;
  trace: TurnTrace;
  preValues: Record<string, unknown>;
  labels: Record<string, string>;
  seed: string;
  defaultConnectionId?: string;
  targetMessageId?: string;
  targetSwipeId?: number;
}

function asText(content: LlmMessageDTO['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
    .join('');
}

function toHistoryMessages(inputMessages: LlmMessageDTO[]): LlmMessage[] {
  return inputMessages
    .filter((m) => (m as unknown as Record<string, unknown>).__isChatHistory === true)
    .map((m) => ({
      role: (m.role === 'assistant' || m.role === 'system' ? m.role : 'user') as LlmMessage['role'],
      content: asText(m.content),
    }));
}

async function raceAbort<T>(promise: Promise<T> | undefined, signal?: AbortSignal): Promise<void> {
  if (!promise) return;
  if (!signal) {
    await promise.catch(() => {});
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    promise
      .catch(() => {})
      .finally(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
  });
}

function extractResultText(res: unknown): string {
  if (typeof res === 'string') return res;
  if (!res || typeof res !== 'object') return '';
  const r = res as Record<string, unknown>;
  if (typeof r.content === 'string') return r.content;
  if (typeof r.text === 'string') return r.text;
  if (Array.isArray(r.choices) && r.choices[0]?.message?.content) {
    return String(r.choices[0].message.content);
  }
  return '';
}

function getSelectedTrackers(preset: DaggerPreset) {
  const { trackers } = indexPreset(preset);
  const filter = preset.entry.trackers;
  if (!filter || filter === '*') return [...trackers.entries()];
  const allowed = new Set(filter);
  return [...trackers.entries()].filter(([k]) => allowed.has(k));
}

export function createDaggerBackend(spindle: SpindleAPI) {
  const pendingPhase2 = new Map<string, Promise<void>>();
  const phase1Records = new Map<string, Phase1Record>();
  const latestPhase1ByChat = new Map<string, string>();
  const latestGenByChat = new Map<string, string>();
  const startedMeta = new Map<string, { targetMessageId?: string; targetSwipeId?: number }>();
  const latestPresetByChat = new Map<string, DaggerPreset>();
  const wiContentByChat = new Map<string, Map<string, string>>();

  const bindingsPath = (userId: string) => `slot-bindings/${userId || 'default'}.json`;

  async function loadSlotBindings(userId: string): Promise<Record<string, SlotBinding>> {
    try {
      const raw = await spindle.storage.read(bindingsPath(userId));
      return JSON.parse(raw) as Record<string, SlotBinding>;
    } catch {
      return {};
    }
  }

  async function saveSlotBindings(userId: string, bindings: Record<string, SlotBinding>): Promise<void> {
    await spindle.storage.write(bindingsPath(userId), JSON.stringify(bindings, null, 2));
  }

  async function buildLumiInputs(
    context: InterceptorContextDTO,
    inputMessages: LlmMessageDTO[],
    chatMessages: ChatGetMessageDTO[],
  ): Promise<LumiInputs> {
    const lastUser = [...chatMessages].reverse().find((m) => m.is_user)?.content ?? '';
    const wiEntries = context.capturedWorldInfo ?? context.activatedWorldInfo ?? [];
    const wiMap = wiContentByChat.get(context.chatId);
    const rawWiText = wiEntries
      .map((e) => {
        const inline = typeof (e as any).content === 'string' ? (e as any).content : '';
        return inline || wiMap?.get(e.id) || '';
      })
      .filter(Boolean)
      .join('\n\n');
    let wiText = rawWiText;
    if (rawWiText && spindle.macros?.resolve) {
      try {
        const res = await spindle.macros.resolve(rawWiText, {
          chatId: context.chatId,
          ...(context.characterId ? { characterId: context.characterId } : {}),
          userId: context.userId,
          commit: false,
        });
        if (typeof res?.text === 'string') wiText = res.text;
      } catch {
        // keep raw world info text
      }
    }

    const macroKeys = ['char', 'user', 'description', 'personality', 'scenario', 'persona'] as const;
    const resolved: Record<string, string> = {};
    if (spindle.macros?.resolve) {
      const opts = {
        chatId: context.chatId,
        ...(context.characterId ? { characterId: context.characterId } : {}),
        userId: context.userId,
        commit: false,
      };
      await Promise.all(
        macroKeys.map(async (key) => {
          try {
            const res = await spindle.macros.resolve(`{{${key}}}`, opts);
            const text = res?.text ?? '';
            // Treat unresolved literal {{key}} as empty
            resolved[key] = text === `{{${key}}}` ? '' : text;
          } catch {
            resolved[key] = '';
          }
        }),
      );
    }

    return {
      char: resolved.char || 'Character',
      user: resolved.user || 'User',
      description: resolved.description || '',
      personality: resolved.personality || '',
      scenario: resolved.scenario || '',
      persona: resolved.persona || '',
      last_user_message: lastUser,
      world_info_text: wiText,
      history: toHistoryMessages(inputMessages),
    };
  }

  function createInferHandler(
    userId: string,
    defaultConnectionId: string | undefined,
    bindings: Record<string, SlotBinding>,
  ) {
    return async (req: InferRequest): Promise<string> => {
      const binding = req.slot ? bindings[req.slot] : undefined;
      const wantedId = binding?.connectionId || defaultConnectionId;
      let conn: { id: string; provider: string; model: string } | null = null;
      if (wantedId && spindle.connections?.get) {
        conn = await spindle.connections.get(wantedId, userId).catch(() => null);
      }
      if (!conn && spindle.connections?.list) {
        const all = await spindle.connections.list(userId).catch(() => []);
        conn = all.find((c) => c.is_default) ?? all[0] ?? null;
      }
      const connectionId = conn?.id || wantedId;
      const provider = conn?.provider;
      const model = binding?.model || conn?.model;
      const params: Record<string, unknown> = { ...(req.parameters ?? {}) };
      if (req.mode === 'json') {
        params.response_format = { type: 'json_object' };
      }

      const reasoning =
        typeof req.reasoning === 'string'
          ? { source: req.reasoning }
          : req.reasoning;

      const res = await spindle.generate.raw({
        type: 'raw',
        connection_id: connectionId,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        messages: req.messages as LlmMessageDTO[],
        parameters: params as any,
        ...(reasoning !== undefined ? { reasoning: reasoning as any } : {}),
        ...(userId ? { userId } : {}),
        signal: req.signal,
      } as any);
      return extractResultText(res);
    };
  }

  async function persistSnapshot(
    chatId: string,
    msg: ChatGetMessageDTO,
    _swipeIdx: number,
    snapshot: SwipeTrackerSnapshot,
  ): Promise<void> {
    const existing = readDaggerMeta(msg) ?? { schemaVersion: 1 as const, bySwipeDate: {} };
    const nextMeta: MessageDaggerMetadata = {
      schemaVersion: 1,
      bySwipeDate: {
        ...existing.bySwipeDate,
        [snapshot.swipeDateKey]: snapshot,
      },
    };
    const caps = (spindle as any).host?.capabilities as Record<string, number> | undefined;
    const patch = caps?.['chat-lean-messages-v1']
      ? { ownMetadata: nextMeta, skipChunkRebuild: true }
      : caps?.['chat-metadata-patch-v1']
        ? { metadata_patch: { dagger: nextMeta }, skipChunkRebuild: true }
        : { metadata: { ...(msg.metadata ?? {}), dagger: nextMeta }, skipChunkRebuild: true };
    try {
      await spindle.chat.updateMessage(chatId, msg.id, patch as any);
    } catch (err) {
      console.error('[Dagger] updateMessage failed:', err);
      throw err;
    }
  }

  async function runPhase2ForMessage(
    record: Phase1Record,
    messageId: string,
    swipeId?: number,
  ): Promise<void> {
    const messages = await spindle.chat.getMessages(record.chatId);
    const msg = messages.find((m) => m.id === messageId);
    if (!msg) return;

    const swipeIdx = typeof swipeId === 'number' ? swipeId : (msg.swipe_id ?? 0);
    const swipeDateKey = getSwipeDateKey(msg.swipe_dates, swipeIdx);
    const replyText =
      Array.isArray(msg.swipes) && typeof msg.swipes[swipeIdx] === 'string'
        ? msg.swipes[swipeIdx]!
        : msg.content;

    const selected = getSelectedTrackers(record.preset);
    const postTrackers = selected.filter(([, { tracker }]) => (tracker.phase ?? 'post') === 'post');
    const values: Record<string, unknown> = { ...record.preValues };
    let finalTrace: TurnTrace = record.trace;

    try {
      if (postTrackers.length > 0) {
        const bindings = await loadSlotBindings(record.userId);
        const targets = postTrackers.map(([, { ns, tracker }]) => {
          const ref = parseRef(tracker.sink, ns);
          if (ref.kind !== 'node') throw new Error(`Invalid tracker sink '${tracker.sink}'`);
          return ref.fqId;
        });

        const evalRes = await evaluateTargets(targets, {
          preset: record.preset,
          phase: 'phase2',
          turnId: `${record.seed}:p2`,
          seed: `${record.seed}:p2`,
          lumi: record.lumi,
          prevTrackers: record.prevTrackers,
          replyText,
          initialOutputs: record.outputs,
          infer: createInferHandler(record.userId, record.defaultConnectionId, bindings),
        });

        for (const [key, { ns, tracker }] of postTrackers) {
          const ref = parseRef(tracker.sink, ns);
          if (ref.kind !== 'node') continue;
          const raw = evalRes.outputs.get(ref.fqId);
          values[key] =
            ref.prop && raw && typeof raw === 'object'
              ? (raw as Record<string, unknown>)[ref.prop]
              : raw;
        }

        finalTrace = {
          ...evalRes.trace,
          nodes: { ...record.trace.nodes, ...evalRes.trace.nodes },
          edges: [...record.trace.edges, ...evalRes.trace.edges],
        };
      }

      const snapshot: SwipeTrackerSnapshot = {
        swipeDateKey,
        status: 'settled',
        values,
        labels: record.labels,
        trace: finalTrace,
      };
      await persistSnapshot(record.chatId, msg, swipeIdx, snapshot);
      spindle.sendToFrontend(
        { type: 'dagger:trackers_updated', chatId: record.chatId, messageId: msg.id, snapshot },
        record.userId,
      );
    } catch (err) {
      const snapshot: SwipeTrackerSnapshot = {
        swipeDateKey,
        status: 'error',
        values,
        labels: record.labels,
        error: err instanceof Error ? err.message : String(err),
        trace: finalTrace,
      };
      await persistSnapshot(record.chatId, msg, swipeIdx, snapshot).catch(() => {});
      spindle.sendToFrontend(
        { type: 'dagger:trackers_updated', chatId: record.chatId, messageId: msg.id, snapshot },
        record.userId,
      );
    }
  }

  async function isDaggerEnabledForChat(chatId: string, userId?: string): Promise<boolean> {
    if (latestPresetByChat.get(chatId)?.enabled === true) return true;
    let presetId: string | null | undefined;
    if (typeof spindle.presets?.getActive === 'function') {
      const active = await spindle.presets.getActive(chatId, userId).catch(() => null);
      presetId = active?.preset_id;
    }
    if (!presetId && typeof spindle.connections?.list === 'function') {
      const conns = await spindle.connections.list(userId).catch(() => []);
      const def = conns.find((c) => c.is_default) ?? conns[0];
      presetId = (def as any)?.preset_id;
    }
    if (presetId && typeof spindle.presets?.get === 'function') {
      const preset = await spindle.presets.get(presetId, userId).catch(() => null);
      const dagger = (preset?.metadata as Record<string, any> | undefined)?.dagger;
      if (dagger && dagger.enabled === true) return true;
    }
    return false;
  }

  // Capture & suppress native World Info when Dagger is enabled on the active preset
  if (typeof spindle.registerWorldInfoInterceptor === 'function') {
    spindle.registerWorldInfoInterceptor(async (ctx) => {
      if (ctx.purpose === 'query' || ctx.entries.length === 0) return;
      try {
        if (!(await isDaggerEnabledForChat(ctx.chatId, ctx.userId))) return;
        const ids = ctx.entries.map((e) => e.id);
        wiContentByChat.set(ctx.chatId, new Map(ctx.entries.map((e) => [e.id, e.content])));
        return { disabled: ids, captured: ids };
      } catch {
        return;
      }
    }, 100);
  }

  // Phase 1: Prompt assembly interceptor
  const disposeInterceptor = spindle.registerInterceptor(
    async (inputMessages: LlmMessageDTO[], context: InterceptorContextDTO) => {
      const preset = context.presetMetadata as DaggerPreset | undefined;
      if (!preset || preset.enabled !== true) {
        return { messages: inputMessages };
      }
      const check = validatePreset(preset);
      if (!check.ok) {
        throw new Error(`Invalid Dagger preset: ${check.errors.join('; ')}`);
      }

      latestPresetByChat.set(context.chatId, preset);
      const isDryRun = Boolean((context as any).dryRun ?? context.isDryRun);

      // Slim Phase 2 -> Turn N+1 barrier for fast CYOA / short turns
      if (!isDryRun) {
        await raceAbort(pendingPhase2.get(context.chatId), context.signal);
      }

      const chatMessages = await spindle.chat.getMessages(context.chatId);
      const prevTrackers = findPrevTrackerValues(chatMessages, preset, context.excludeMessageId);
      const lumi = await buildLumiInputs(context, inputMessages, chatMessages);
      const bindings = await loadSlotBindings(context.userId);
      const defaultConnId = context.mainDispatch?.descriptor?.connectionId;

      const selected = getSelectedTrackers(preset);
      const labels: Record<string, string> = {};
      const preTrackers = selected.filter(([k, { tracker }]) => {
        labels[k] = tracker.label || k;
        return tracker.phase === 'pre';
      });

      const replyRef = parseRef(preset.entry.reply.messages, '');
      if (replyRef.kind !== 'node') {
        throw new Error(`Invalid entry.reply.messages: ${preset.entry.reply.messages}`);
      }
      const phase1Targets = [
        replyRef.fqId,
        ...preTrackers.map(([, { ns, tracker }]) => {
          const ref = parseRef(tracker.sink, ns);
          if (ref.kind !== 'node') throw new Error(`Invalid pre tracker sink: ${tracker.sink}`);
          return ref.fqId;
        }),
      ];

      const seed = `${context.chatId}:${context.generationId || Date.now()}`;
      if (!isDryRun) {
        spindle.sendToFrontend({ type: 'dagger:progress', chatId: context.chatId, reset: true }, context.userId);
      }
      try {
        const res = await evaluateTargets(phase1Targets, {
          preset,
          phase: 'phase1',
          turnId: seed,
          seed,
          lumi,
          prevTrackers,
          isDryRun,
          signal: context.signal,
          infer: createInferHandler(context.userId, defaultConnId, bindings),
          onProgress: (evt) => {
            if (!isDryRun) {
              spindle.sendToFrontend(
                { type: 'dagger:progress', chatId: context.chatId, ...evt },
                context.userId,
              );
            }
          },
        });

        const preValues: Record<string, unknown> = {};
        for (const [key, { ns, tracker }] of preTrackers) {
          const ref = parseRef(tracker.sink, ns);
          if (ref.kind !== 'node') continue;
          const raw = res.outputs.get(ref.fqId);
          preValues[key] =
            ref.prop && raw && typeof raw === 'object'
              ? (raw as Record<string, unknown>)[ref.prop]
              : raw;
        }

        if (!isDryRun) {
          const genId = context.generationId || latestGenByChat.get(context.chatId) || seed;
          phase1Records.set(genId, {
            preset,
            userId: context.userId,
            chatId: context.chatId,
            lumi,
            prevTrackers,
            outputs: res.outputs,
            trace: res.trace,
            preValues,
            labels,
            seed,
            defaultConnectionId: defaultConnId,
          });
          latestPhase1ByChat.set(context.chatId, genId);
        }

        const assembled = res.outputs.get(replyRef.fqId);
        if (!Array.isArray(assembled)) {
          return { messages: inputMessages };
        }
        const rawOut = assembled as Array<LlmMessageDTO & { __isChatHistory?: boolean; __daggerLabel?: string }>;
        const breakdown: Array<{ messageIndex: number; name: string }> = [];
        const outMessages: LlmMessageDTO[] = rawOut.map((m, messageIndex) => {
          const { __daggerLabel, ...clean } = m;
          if (m.__isChatHistory !== true) {
            breakdown.push({
              messageIndex,
              name: __daggerLabel || `Block ${breakdown.length + 1}`,
            });
          }
          return clean as LlmMessageDTO;
        });
        if (!isDryRun) {
          spindle.sendToFrontend(
            { type: 'dagger:progress', chatId: context.chatId, phase1Done: true },
            context.userId,
          );
        }
        return {
          messages: outMessages,
          breakdown,
        };
      } catch (err) {
        if (!isDryRun) {
          spindle.sendToFrontend({ type: 'dagger:progress', chatId: context.chatId, done: true }, context.userId);
        }
        throw err;
      }
    },
    {
      priority: 100,
      required: true,
      match: {
        presetField: { path: ['enabled'], oneOf: [true] },
        generationTypes: ['normal', 'regenerate', 'swipe', 'continue'],
      },
    },
  );

  // Correlate Phase 1 -> targetMessageId / targetSwipeId (may fire before registerInterceptor)
  const offStarted = spindle.on('GENERATION_STARTED', (payload) => {
    if (!payload.generationId) return;
    if (payload.chatId) latestGenByChat.set(payload.chatId, payload.generationId);
    startedMeta.set(payload.generationId, {
      targetMessageId: payload.targetMessageId,
      targetSwipeId: typeof payload.targetSwipeId === 'number' ? payload.targetSwipeId : undefined,
    });
  });

  // Phase 2: Post-turn trackers & clear derivation display once streaming ends
  const offEnded = spindle.on('GENERATION_ENDED', (payload) => {
    const genId = payload.generationId || (payload.chatId ? latestPhase1ByChat.get(payload.chatId) : undefined);
    const meta = genId ? startedMeta.get(genId) : undefined;
    if (genId) startedMeta.delete(genId);
    const rec = genId ? phase1Records.get(genId) : undefined;
    if (!rec) return;
    phase1Records.delete(genId!);
    spindle.sendToFrontend({ type: 'dagger:progress', chatId: rec.chatId, done: true }, rec.userId);
    if ((payload as any).error) return;

    const messageId = payload.messageId || meta?.targetMessageId;
    if (!messageId) return;

    const job = runPhase2ForMessage(rec, messageId, meta?.targetSwipeId).finally(() => {
      if (pendingPhase2.get(rec.chatId) === job) {
        pendingPhase2.delete(rec.chatId);
      }
    });
    pendingPhase2.set(rec.chatId, job);
  });

  const offStopped = spindle.on('GENERATION_STOPPED', (payload) => {
    const genId = payload.generationId;
    const rec = genId ? phase1Records.get(genId) : undefined;
    if (genId) {
      phase1Records.delete(genId);
      startedMeta.delete(genId);
    }
    if (rec) {
      spindle.sendToFrontend({ type: 'dagger:progress', chatId: rec.chatId, done: true }, rec.userId);
    }
  });

  // Frontend RPC handlers
  const offFrontend = spindle.onFrontendMessage(async (raw, userId) => {
    const msg = raw as Record<string, any>;
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'dagger:get_chat_trackers' && typeof msg.chatId === 'string') {
      const messages = await spindle.chat.getMessages(msg.chatId);
      const items = messages
        .filter((m) => !m.is_user)
        .map((m) => ({ messageId: m.id, snapshot: getActiveSwipeSnapshot(m) }))
        .filter((x) => x.snapshot !== null);
      spindle.sendToFrontend({ type: 'dagger:chat_trackers', chatId: msg.chatId, items }, userId);
      return;
    }

    if (msg.type === 'dagger:rerun_trackers' && typeof msg.chatId === 'string' && typeof msg.messageId === 'string') {
      const preset = latestPresetByChat.get(msg.chatId);
      if (!preset) return;
      const messages = await spindle.chat.getMessages(msg.chatId);
      const targetIdx = messages.findIndex((m) => m.id === msg.messageId);
      if (targetIdx < 0) return;
      const prevTrackers = findPrevTrackerValues(messages.slice(0, targetIdx), preset);
      const labels: Record<string, string> = {};
      for (const [k, { tracker }] of getSelectedTrackers(preset)) {
        labels[k] = tracker.label || k;
      }
      const record: Phase1Record = {
        preset,
        userId,
        chatId: msg.chatId,
        lumi: {},
        prevTrackers,
        outputs: new Map(),
        trace: {
          turnId: `rerun:${Date.now()}`,
          phase: 'phase1',
          startedAt: Date.now(),
          durationMs: 0,
          nodes: {},
          edges: [],
        },
        preValues: {},
        labels,
        seed: `rerun:${msg.chatId}:${Date.now()}`,
      };
      const job = runPhase2ForMessage(record, msg.messageId).finally(() => {
        if (pendingPhase2.get(msg.chatId) === job) pendingPhase2.delete(msg.chatId);
      });
      pendingPhase2.set(msg.chatId, job);
      return;
    }

    if (msg.type === 'dagger:get_slot_bindings') {
      const bindings = await loadSlotBindings(userId);
      spindle.sendToFrontend({ type: 'dagger:slot_bindings', bindings }, userId);
      return;
    }

    if (msg.type === 'dagger:set_slot_bindings' && msg.bindings && typeof msg.bindings === 'object') {
      await saveSlotBindings(userId, msg.bindings as Record<string, SlotBinding>);
      spindle.sendToFrontend({ type: 'dagger:slot_bindings', bindings: msg.bindings }, userId);
    }
  });

  return {
    dispose() {
      disposeInterceptor();
      offStarted();
      offEnded();
      offStopped();
      offFrontend();
    },
  };
}

declare const spindle: SpindleAPI | undefined;
if (typeof spindle !== 'undefined') {
  createDaggerBackend(spindle);
}
