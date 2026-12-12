import {
  TurnMemoCache,
  executePhase1,
  executePhase2,
  hashString,
  hashValue,
  isPlainObject,
  matchesPortType,
  validatePresetDocument,
  type DaggerPresetDocument,
  type ExecutionPlan,
  type LlmMessage,
  type MessageDaggerMetadata,
  type NodeOutputs,
  type RuntimeHost,
  type SlotBinding,
  type SwipeTrackerSnapshot,
  type TurnTrace,
} from '@dagger/core/runtime';
import type {
  ChatGetMessageDTO,
  ConnectionProfileDTO,
  GenerationEndedPayloadDTO,
  GenerationStartedPayloadDTO,
  GenerationStoppedPayloadDTO,
  InterceptorContextDTO,
  InterceptorResultDTO,
  LlmMessageDTO,
  MessageSwipedPayloadDTO,
  SpindleAPI,
} from 'lumiverse-spindle-types';
import type {
  BackendToFrontendMessage,
  ChatMessageTrackersSummary,
  ConnectionSummary,
  FrontendToBackendMessage,
} from './protocol';
import { dispatchNormalizedInference } from './provider-adapter';
import {
  KeyedMutex,
  findSwipeIndexByKey,
  getDaggerMetadata,
  getSwipeKey,
  getSwipeText,
  isMessageHidden,
  mergeMessageDaggerSnapshot,
  resolvePrevTrackers,
} from './tracker-store';

const SLOT_BINDINGS_PATH = 'settings/slot-bindings.json';
const MAX_TRACES_PER_CHAT = 10;
const MAX_TRACKED_CHATS = 16;
const STALE_GEN_TTL_MS = 10 * 60 * 1000;

interface ActiveGenerationMeta {
  generationId: string;
  chatId: string;
  targetMessageId?: string;
  targetSwipeId?: number;
  characterId?: string;
  generationType?: string;
  userId?: string;
  startedAt: number;
}

interface Phase1RunRecord {
  generationId: string;
  chatId: string;
  userId?: string;
  presetId: string | null;
  plan: ExecutionPlan;
  parentRef?: { messageId: string; swipeKey: string };
  prevTrackers: Record<string, unknown>;
  preTrackerValues: Record<string, unknown>;
  nodeOutputs: Map<string, NodeOutputs>;
  trace: TurnTrace;
  connectionId?: string;
  characterId?: string | null;
  isContinuePassthrough?: boolean;
  createdAt: number;
}

interface InFlightPhase2Job {
  key: string;
  chatId: string;
  messageId: string;
  swipeKey?: string;
  parentMessageId?: string;
  controller: AbortController;
  promise: Promise<void>;
}

export interface DaggerBackendHandle {
  dispose(): void;
  getTraces(chatId: string): TurnTrace[];
}

function asTextContent(content: LlmMessageDTO['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function toSummary(msg: ChatGetMessageDTO, swipeIdx?: number): ChatMessageTrackersSummary | null {
  const swipeKey = getSwipeKey(msg, swipeIdx);
  const dMeta = getDaggerMetadata(msg);
  const snapshot = dMeta?.bySwipeDate?.[swipeKey];
  if (!snapshot) return null;
  const activeContentHash = hashString(getSwipeText(msg, swipeIdx));
  return {
    messageId: msg.id,
    swipeKey,
    activeContentHash,
    snapshot,
    isStale: Boolean(snapshot.contentHash && snapshot.contentHash !== activeContentHash),
  };
}

function toHistoryLlmMessages(
  chatMessages: ChatGetMessageDTO[],
  upToMessageId?: string,
): LlmMessageDTO[] {
  const sorted = [...chatMessages].sort((a, b) => a.index_in_chat - b.index_in_chat);
  const out: LlmMessageDTO[] = [];
  for (const m of sorted) {
    if (isMessageHidden(m)) continue;
    const text = getSwipeText(m);
    if (text.trim().length > 0) {
      out.push({
        role: m.role ?? (m.is_user ? 'user' : 'assistant'),
        content: text,
        ...(m.name ? { name: m.name } : {}),
        __isChatHistory: true,
      });
    }
    if (upToMessageId && m.id === upToMessageId) break;
  }
  return out;
}

export function createDaggerBackend(spindle: SpindleAPI): DaggerBackendHandle {
  const memoCache = new TurnMemoCache(256);
  const writeMutex = new KeyedMutex();
  const activeGenerations = new Map<string, ActiveGenerationMeta>();
  const latestGenByChat = new Map<string, string>();
  const phase1RunsByGen = new Map<string, Phase1RunRecord>();
  const latestPhase1ByChat = new Map<string, string>();
  const inFlightPhase2 = new Map<string, InFlightPhase2Job>();
  const tracesByChat = new Map<string, TurnTrace[]>();
  const slotBindingsCache = new Map<string, Record<string, SlotBinding>>();
  const ownMetadataWriteCounts = new Map<string, number>();
  const disposers: Array<() => void> = [];

  const evictStaleRecords = () => {
    const cutoff = Date.now() - STALE_GEN_TTL_MS;
    for (const [k, v] of activeGenerations) {
      if (v.startedAt < cutoff) activeGenerations.delete(k);
    }
    for (const [k, v] of phase1RunsByGen) {
      if (v.createdAt < cutoff) phase1RunsByGen.delete(k);
    }
  };

  const sendUI = (msg: BackendToFrontendMessage, userId?: string) => {
    try {
      spindle.sendToFrontend(msg, userId);
    } catch {
      // No frontend connected
    }
  };

  const pushTrace = (chatId: string, trace: TurnTrace, userId?: string) => {
    const existing = tracesByChat.get(chatId);
    const list = existing ?? [];
    // Refresh LRU chat ordering
    if (existing) tracesByChat.delete(chatId);
    const idx = list.findIndex((t) => t.id === trace.id);
    if (idx !== -1) {
      list[idx] = trace;
    } else {
      list.unshift(trace);
      if (list.length > MAX_TRACES_PER_CHAT) list.length = MAX_TRACES_PER_CHAT;
    }
    tracesByChat.set(chatId, list);
    if (tracesByChat.size > MAX_TRACKED_CHATS) {
      const oldestChat = tracesByChat.keys().next().value;
      if (oldestChat !== undefined) tracesByChat.delete(oldestChat);
    }
    sendUI({ type: 'dagger:trace_updated', chatId, trace }, userId);
  };

  const loadSlotBindings = async (userId?: string): Promise<Record<string, SlotBinding>> => {
    const cacheKey = userId ?? '__default__';
    const cached = slotBindingsCache.get(cacheKey);
    if (cached) return { ...cached };
    try {
      const data = await spindle.userStorage.getJson<Record<string, SlotBinding>>(
        SLOT_BINDINGS_PATH,
        userId ? { userId } : undefined,
      );
      const clean = isPlainObject(data) ? data : {};
      slotBindingsCache.set(cacheKey, clean);
      return { ...clean };
    } catch {
      return {};
    }
  };

  const saveSlotBindings = async (
    bindings: Record<string, SlotBinding>,
    userId?: string,
  ): Promise<void> => {
    const cacheKey = userId ?? '__default__';
    await spindle.userStorage.setJson(SLOT_BINDINGS_PATH, bindings, userId ? { userId } : undefined);
    slotBindingsCache.set(cacheKey, { ...bindings });
    memoCache.clear();
  };

  const resolveConnectionForSlot = async (
    slot: string,
    doc: DaggerPresetDocument,
    fallbackConnectionId: string | undefined,
    userId?: string,
  ): Promise<{ connection: ConnectionProfileDTO; modelOverride?: string; maxContextTokens?: number }> => {
    const bindings = await loadSlotBindings(userId);
    const slotDecl = doc.slots?.[slot];
    const binding =
      bindings[slot] ??
      (slotDecl?.tier && slotDecl.tier !== 'inherit_chat' ? bindings[slotDecl.tier] : undefined);

    let connection: ConnectionProfileDTO | null = null;
    if (binding?.connectionId) {
      connection = await spindle.connections.get(binding.connectionId, userId);
    }
    if (!connection && fallbackConnectionId) {
      connection = await spindle.connections.get(fallbackConnectionId, userId);
    }
    if (!connection) {
      const all = await spindle.connections.list(userId);
      connection = all.find((c) => c.is_default) ?? all[0] ?? null;
    }
    if (!connection) {
      throw new Error(`No Lumiverse connection available for Dagger slot '${slot}'`);
    }
    return {
      connection,
      modelOverride: binding?.model,
      maxContextTokens: binding?.maxContextTokens ?? slotDecl?.maxContextTokens,
    };
  };

  const getChatMessages = async (chatId: string): Promise<ChatGetMessageDTO[]> => {
    const res = await spindle.chat.getMessages(chatId);
    return Array.isArray(res) ? res : [];
  };

  const buildRuntimeHost = (params: {
    chatId: string;
    characterId?: string | null;
    userId?: string;
    doc: DaggerPresetDocument;
    fallbackConnectionId?: string;
    incomingMessages?: LlmMessageDTO[];
    activatedWorldInfo?: readonly { content?: string; [k: string]: unknown }[];
    generationType?: string;
    phase: 1 | 2;
  }): RuntimeHost => {
    const macroResolve = async (tpl: string, commit: boolean): Promise<string> => {
      const res = await spindle.macros.resolve(tpl, {
        chatId: params.chatId,
        ...(params.characterId ? { characterId: params.characterId } : {}),
        ...(params.userId ? { userId: params.userId } : {}),
        commit,
      });
      return res.text ?? '';
    };

    return {
      async resolveLumiSource(source: string): Promise<unknown> {
        switch (source) {
          case 'char':
          case 'user':
          case 'persona':
          case 'description':
          case 'personality':
          case 'scenario':
            return macroResolve(`{{${source}}}`, false);
          case 'last_user_message':
            return macroResolve('{{lastUserMessage}}', false);
          case 'last_char_message':
            return macroResolve('{{lastCharMessage}}', false);
          case 'generation_type':
            return params.generationType ?? 'normal';
          case 'is_continue':
            return params.generationType === 'continue';
          case 'history': {
            const incoming = params.incomingMessages ?? [];
            const historyMsgs = incoming.filter((m) => m.__isChatHistory === true);
            const selected = historyMsgs.length > 0 ? historyMsgs : incoming.filter((m) => m.role !== 'system');
            return selected.map((m) => ({
              role: m.role,
              content: asTextContent(m.content),
              ...(m.name ? { name: m.name } : {}),
              __isChatHistory: true,
            })) satisfies LlmMessage[];
          }
          case 'native_messages':
            return (params.incomingMessages ?? []).map((m) => ({
              role: m.role,
              content: asTextContent(m.content),
              ...(m.name ? { name: m.name } : {}),
              ...(m.__isChatHistory ? { __isChatHistory: true } : {}),
            })) satisfies LlmMessage[];
          case 'world_info_items':
            return (params.activatedWorldInfo ?? []) as unknown[];
          case 'world_info_text':
            return (params.activatedWorldInfo ?? [])
              .map((e) => (typeof e.content === 'string' ? e.content.trim() : ''))
              .filter(Boolean)
              .join('\n\n');
          case 'memories_items': {
            try {
              const res = await spindle.chats.getMemories(
                params.chatId,
                params.userId ? { userId: params.userId } : undefined,
              );
              return Array.isArray(res?.chunks) ? res.chunks : [];
            } catch {
              return [];
            }
          }
          case 'memories_text': {
            try {
              const res = await spindle.chats.getMemories(
                params.chatId,
                params.userId ? { userId: params.userId } : undefined,
              );
              const chunks = Array.isArray(res?.chunks) ? res.chunks : [];
              return chunks
                .map((m) => (isPlainObject(m) && typeof m.content === 'string' ? m.content.trim() : ''))
                .filter(Boolean)
                .join('\n\n');
            } catch {
              return '';
            }
          }
          default:
            return '';
        }
      },

      resolveMacro: macroResolve,

      async describeSlot(slot: string) {
        const resolved = await resolveConnectionForSlot(
          slot,
          params.doc,
          params.fallbackConnectionId,
          params.userId,
        );
        const model = resolved.modelOverride || resolved.connection.model;
        return {
          key: `${resolved.connection.id}:${model}`,
          model,
          maxContextTokens: resolved.maxContextTokens,
        };
      },

      async runInference(req) {
        const resolved = await resolveConnectionForSlot(
          req.slot,
          params.doc,
          params.fallbackConnectionId,
          params.userId,
        );
        return dispatchNormalizedInference(
          spindle,
          resolved.connection,
          resolved.modelOverride,
          req,
          params.userId,
        );
      },

      async countTokens(messages, model) {
        const res = await spindle.tokens.countMessages(
          messages.map((m) => ({ role: m.role, content: m.content })),
          model ? { model } : undefined,
        );
        return res.total_tokens;
      },

      onNodeProgress(ev) {
        sendUI(
          {
            type: 'dagger:phase_progress',
            chatId: params.chatId,
            phase: ev.phase,
            state: ev.state === 'error' ? 'error' : 'running',
            label:
              ev.phase === 1
                ? `Evaluating derivation: ${ev.nodeFqn} (${ev.completedCount}/${ev.totalEstimate})`
                : `Settling tracker node: ${ev.nodeFqn} (${ev.completedCount}/${ev.totalEstimate})`,
            nodeFqn: ev.nodeFqn,
            completedCount: ev.completedCount,
            totalEstimate: ev.totalEstimate,
          },
          params.userId,
        );
      },
    };
  };

  /**
   * Persist a swipe snapshot using the safest available host metadata patch API
   * (`ownMetadata` > `metadata_patch` > RMW `metadata`), serialized per `(chatId, messageId)`
   * and ref-counted so Dagger ignores its own `MESSAGE_EDITED` echo.
   */
  const persistSwipeSnapshot = async (
    chatId: string,
    messageId: string,
    swipeKey: string,
    snapshot: SwipeTrackerSnapshot,
    userId?: string,
  ): Promise<ChatMessageTrackersSummary | null> => {
    return writeMutex.run(`${chatId}|${messageId}`, async () => {
      const messages = await getChatMessages(chatId);
      const target = messages.find((m) => m.id === messageId);
      if (!target) return null;

      const prevDagger = getDaggerMetadata(target) ?? { schemaVersion: 1 as const, bySwipeDate: {} };
      const nextDagger: MessageDaggerMetadata = {
        schemaVersion: 1,
        bySwipeDate: {
          ...prevDagger.bySwipeDate,
          [swipeKey]: snapshot,
        },
      };

      const caps = (spindle as unknown as { host?: { capabilities?: Record<string, number> } }).host
        ?.capabilities;
      const patch =
        caps && caps['chat-lean-messages-v1']
          ? { ownMetadata: nextDagger, skipChunkRebuild: true }
          : caps && caps['chat-metadata-patch-v1']
            ? { metadata_patch: { dagger: nextDagger }, skipChunkRebuild: true }
            : {
                metadata: mergeMessageDaggerSnapshot(
                  target.metadata as Record<string, unknown> | undefined,
                  swipeKey,
                  snapshot,
                ),
                skipChunkRebuild: true,
              };

      const writeTag = `${chatId}|${messageId}`;
      ownMetadataWriteCounts.set(writeTag, (ownMetadataWriteCounts.get(writeTag) ?? 0) + 1);
      try {
        await spindle.chat.updateMessage(chatId, messageId, patch);
      } finally {
        // Keep count alive briefly for async IPC echo of MESSAGE_EDITED, then decrement cleanly
        setTimeout(() => {
          const cur = ownMetadataWriteCounts.get(writeTag) ?? 0;
          if (cur <= 1) ownMetadataWriteCounts.delete(writeTag);
          else ownMetadataWriteCounts.set(writeTag, cur - 1);
        }, 250);
      }

      const activeSwipeIdx = target.swipe_id ?? 0;
      const activeKey = getSwipeKey(target, activeSwipeIdx);
      const activeContentHash = hashString(getSwipeText(target, activeSwipeIdx));
      const summary: ChatMessageTrackersSummary = {
        messageId,
        swipeKey: activeKey,
        activeContentHash,
        snapshot: activeKey === swipeKey ? snapshot : (nextDagger.bySwipeDate[activeKey] ?? snapshot),
        isStale:
          activeKey === swipeKey
            ? Boolean(snapshot.contentHash && snapshot.contentHash !== activeContentHash)
            : false,
      };
      sendUI({ type: 'dagger:trackers_updated', chatId, messageId, summary }, userId);
      return summary;
    });
  };

  /**
   * Wait on ALL in-flight Phase 2 jobs in `chatId` (excluding the currently staged target message),
   * raced against `signal` and bounded by `timeoutMs`.
   * Because Turn N's Phase 2 runs on Turn N's *assistant* message while Turn N+1's immediate parent
   * is Turn N+1's *user* message, matching by chatId (excluding target) ensures the barrier fires!
   */
  const awaitPhase2Barrier = async (
    chatId: string,
    excludeTargetId: string | undefined,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<{ hadJobs: boolean; waitedMs: number; timedOut: boolean }> => {
    const matching: InFlightPhase2Job[] = [];
    for (const job of inFlightPhase2.values()) {
      if (job.chatId === chatId && job.messageId !== excludeTargetId) {
        matching.push(job);
      }
    }
    if (matching.length === 0) return { hadJobs: false, waitedMs: 0, timedOut: false };

    const start = Date.now();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    await new Promise<void>((resolve) => {
      const onAbort = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, timeoutMs);

      Promise.allSettled(matching.map((j) => j.promise)).then(() => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });

    return { hadJobs: true, waitedMs: Date.now() - start, timedOut };
  };

  // 1) Subscribe to GENERATION_STARTED for Phase 1 <-> Phase 2 correlation
  disposers.push(
    spindle.on('GENERATION_STARTED', (payload: GenerationStartedPayloadDTO) => {
      evictStaleRecords();
      const p = payload as GenerationStartedPayloadDTO & {
        targetMessageId?: string;
        targetSwipeId?: number;
        characterId?: string;
        generationType?: string;
        userId?: string;
      };
      if (!p.generationId || !p.chatId) return;
      activeGenerations.set(p.generationId, {
        generationId: p.generationId,
        chatId: p.chatId,
        targetMessageId: p.targetMessageId,
        targetSwipeId: p.targetSwipeId,
        characterId: p.characterId,
        generationType: p.generationType,
        userId: p.userId,
        startedAt: Date.now(),
      });
      latestGenByChat.set(p.chatId, p.generationId);
    }),
  );

  // 2) Register opt-in required interceptor (Phase 1)
  disposers.push(
    spindle.registerInterceptor(
      async (
        messages: LlmMessageDTO[],
        context: InterceptorContextDTO,
      ): Promise<LlmMessageDTO[] | InterceptorResultDTO> => {
        const isDryRun = Boolean(
          (context as unknown as { dryRun?: boolean }).dryRun ?? context.isDryRun,
        );
        const validation = validatePresetDocument(context.presetMetadata);
        if (!validation.ok || !validation.plan) {
          const firstErr =
            validation.diagnostics.find((d) => d.severity === 'error')?.message ??
            'Invalid Dagger preset';
          spindle.toast.error(`Dagger validation failed: ${firstErr}`);
          throw new Error(`Dagger preset invalid: ${firstErr}`);
        }
        const plan = validation.plan;
        const doc = plan.document;
        const userId = context.userId;
        const chatId = context.chatId;
        const generationId = context.generationId || latestGenByChat.get(chatId) || `gen-${Date.now()}`;
        const activeGen = activeGenerations.get(generationId);

        // Fetch chat messages to infer target/parent
        let chatMessages = await getChatMessages(chatId);
        const sortedTail = [...chatMessages].sort((a, b) => a.index_in_chat - b.index_in_chat);
        const lastMsg = sortedTail.at(-1);
        const stagedAssistantId =
          lastMsg && !lastMsg.is_user && getSwipeText(lastMsg).trim() === '' ? lastMsg.id : undefined;

        const excludeTargetId =
          context.excludeMessageId ??
          activeGen?.targetMessageId ??
          (context.generationType === 'regenerate' ||
          context.generationType === 'swipe' ||
          context.generationType === 'continue'
            ? lastMsg?.id
            : stagedAssistantId);

        // Wait on any in-flight Phase 2 jobs in this chat BEFORE resolving .prev!
        let barrierWaitedMs = 0;
        let barrierTimeout = false;
        if (!isDryRun) {
          const barrier = await awaitPhase2Barrier(
            chatId,
            excludeTargetId,
            doc.runtime?.barrierTimeoutMs ?? 6_000,
            context.signal,
          );
          barrierWaitedMs = barrier.waitedMs;
          barrierTimeout = barrier.timedOut;
          if (barrier.hadJobs && !barrierTimeout) {
            chatMessages = await getChatMessages(chatId);
          } else if (barrierTimeout) {
            sendUI(
              {
                type: 'dagger:phase_progress',
                chatId,
                phase: 1,
                state: 'warning',
                label: 'Previous turn trackers still settling; using prior snapshot',
              },
              userId,
            );
          }
        }

        const prevRes = resolvePrevTrackers(chatMessages, plan, {
          excludeTargetMessageId: excludeTargetId,
        });

        // Resolve fallback connectionId across both newer (`mainDispatch`) and older (`context.connectionId`) hosts
        const fallbackConnectionId =
          context.mainDispatch?.descriptor?.connectionId ??
          (context as unknown as { connectionId?: string }).connectionId;

        // On `continue` with default `passthrough_native`, preserve native continuation prompt
        // AND carry forward the target swipe's existing `preValues` so Phase 2 never wipes them!
        if (context.generationType === 'continue' && doc.entry.reply.onContinue !== 'run') {
          if (!isDryRun) {
            const targetMsg = excludeTargetId
              ? chatMessages.find((m) => m.id === excludeTargetId)
              : undefined;
            const targetSwipeIdx = activeGen?.targetSwipeId ?? targetMsg?.swipe_id ?? 0;
            const existingSnap = targetMsg
              ? getDaggerMetadata(targetMsg)?.bySwipeDate?.[getSwipeKey(targetMsg, targetSwipeIdx)]
              : undefined;

            const runRecord: Phase1RunRecord = {
              generationId,
              chatId,
              userId,
              presetId: context.presetId,
              plan,
              parentRef: existingSnap?.parentRef ?? prevRes.parentRef,
              prevTrackers: prevRes.prevTrackers,
              preTrackerValues: { ...(existingSnap?.preValues ?? {}) },
              nodeOutputs: new Map(),
              trace: {
                id: generationId,
                chatId,
                generationId,
                startedAt: new Date().toISOString(),
                durationMs: 0,
                isDryRun: false,
                barrierWaitedMs,
                barrierTimeout,
                cacheWarnings: [...plan.cacheWarnings],
                nodes: [],
              },
              connectionId: fallbackConnectionId,
              characterId: context.characterId ?? activeGen?.characterId,
              isContinuePassthrough: true,
              createdAt: Date.now(),
            };
            phase1RunsByGen.set(generationId, runRecord);
            latestPhase1ByChat.set(chatId, generationId);
          }
          return messages;
        }

        // Resolve preset context budget if available
        let defaultMaxContextTokens: number | undefined;
        if (context.presetId) {
          try {
            const preset = await spindle.presets.get(context.presetId, userId);
            const params = preset?.parameters as Record<string, unknown> | undefined;
            const maxCtx = typeof params?.max_context_length === 'number' ? params.max_context_length : undefined;
            const maxTok = typeof params?.max_tokens === 'number' ? params.max_tokens : 0;
            if (maxCtx && maxCtx > maxTok) {
              defaultMaxContextTokens = maxCtx - maxTok;
            }
          } catch {
            // Optional
          }
        }

        const host = buildRuntimeHost({
          chatId,
          characterId: context.characterId ?? activeGen?.characterId,
          userId,
          doc,
          fallbackConnectionId,
          incomingMessages: messages,
          activatedWorldInfo: context.activatedWorldInfo as
            | readonly { content?: string; [k: string]: unknown }[]
            | undefined,
          generationType: context.generationType,
          phase: 1,
        });

        try {
          const p1 = await executePhase1(plan, {
            chatId,
            generationId,
            presetHash: hashValue(doc),
            parentMessageId: prevRes.parentRef?.messageId ?? 'root',
            parentSwipeKey: prevRes.parentRef?.swipeKey ?? 'root',
            parentContentHash: prevRes.parentContentHash,
            swipeNonce: `${generationId}:${activeGen?.targetSwipeId ?? 0}`,
            isDryRun,
            defaultMaxContextTokens,
            targetModel: context.mainDispatch?.descriptor?.model,
            prevTrackers: prevRes.prevTrackers,
            memoCache,
            host,
            signal: context.signal,
          });

          p1.trace.barrierWaitedMs = barrierWaitedMs;
          p1.trace.barrierTimeout = barrierTimeout;

          if (!isDryRun) {
            const runRecord: Phase1RunRecord = {
              generationId,
              chatId,
              userId,
              presetId: context.presetId,
              plan,
              parentRef: prevRes.parentRef,
              prevTrackers: prevRes.prevTrackers,
              preTrackerValues: p1.preTrackerValues,
              nodeOutputs: p1.nodeOutputs,
              trace: p1.trace,
              connectionId: fallbackConnectionId,
              characterId: context.characterId ?? activeGen?.characterId,
              createdAt: Date.now(),
            };
            phase1RunsByGen.set(generationId, runRecord);
            latestPhase1ByChat.set(chatId, generationId);
            pushTrace(chatId, p1.trace, userId);
          }

          sendUI(
            { type: 'dagger:phase_progress', chatId, phase: 1, state: 'idle', label: '' },
            userId,
          );

          return {
            messages: p1.messages.map((m) => ({
              role: m.role,
              content: m.content,
              ...(m.name ? { name: m.name } : {}),
              ...(m.__isChatHistory ? { __isChatHistory: true } : {}),
            })),
            ...(p1.parameters ? { parameters: p1.parameters } : {}),
            breakdown: p1.breakdownHints,
          };
        } catch (err) {
          sendUI(
            {
              type: 'dagger:phase_progress',
              chatId,
              phase: 1,
              state: 'error',
              label: `Derivation failed: ${err instanceof Error ? err.message : String(err)}`,
            },
            userId,
          );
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
    ),
  );

  // 3) Phase 2 on GENERATION_ENDED
  disposers.push(
    spindle.on('GENERATION_ENDED', (payload: GenerationEndedPayloadDTO) => {
      const p = payload as GenerationEndedPayloadDTO & {
        error?: unknown;
        generationType?: string;
        userId?: string;
      };
      const genId = p.generationId ?? latestPhase1ByChat.get(p.chatId);
      const activeGen = genId ? activeGenerations.get(genId) : undefined;
      // Always clean up activeGenerations immediately (prevents memory leaks on non-Dagger turns!)
      if (genId) activeGenerations.delete(genId);

      if (p.error || p.generationType === 'impersonate' || p.generationType === 'quiet') {
        if (genId) phase1RunsByGen.delete(genId);
        return;
      }
      if (!genId) return;
      const runRecord = phase1RunsByGen.get(genId);
      if (!runRecord) return; // Non-Dagger turn
      phase1RunsByGen.delete(genId);

      const messageId = p.messageId ?? activeGen?.targetMessageId;
      if (!messageId) return;
      if (runRecord.plan.postTrackers.length === 0 && runRecord.plan.preTrackers.length === 0) {
        return;
      }

      const userId = runRecord.userId ?? p.userId;
      const controller = new AbortController();
      // Register placeholder synchronously BEFORE any await so Turn N+1 barrier ALWAYS sees it!
      const placeholderKey = `${runRecord.chatId}|${messageId}|gen:${genId}`;
      let activeJobKey = placeholderKey;
      let jobPromise!: Promise<void>;

      const jobEntry: InFlightPhase2Job = {
        key: placeholderKey,
        chatId: runRecord.chatId,
        messageId,
        parentMessageId: runRecord.parentRef?.messageId,
        controller,
        promise: Promise.resolve(),
      };
      inFlightPhase2.set(placeholderKey, jobEntry);

      jobPromise = (async () => {
        try {
          const chatMessages = await getChatMessages(runRecord.chatId);
          const targetMsg = chatMessages.find((m) => m.id === messageId);
          if (!targetMsg || controller.signal.aborted) return;

          const targetSwipeIdx = activeGen?.targetSwipeId ?? targetMsg.swipe_id ?? 0;
          const swipeKey = getSwipeKey(targetMsg, targetSwipeIdx);
          // ALWAYS prefer the saved full swipe text over `p.content` (on `continue`, `p.content` is only the suffix!)
          const savedText = getSwipeText(targetMsg, targetSwipeIdx);
          const swipeText = savedText || p.content || '';
          const contentHash = hashString(swipeText);
          const resolvedKey = `${runRecord.chatId}|${messageId}|${swipeKey}`;

          // Re-key from placeholder to resolved swipeKey, aborting any older job on the same swipe
          inFlightPhase2.delete(placeholderKey);
          const existingJob = inFlightPhase2.get(resolvedKey);
          if (existingJob && existingJob.controller !== controller) {
            existingJob.controller.abort(new Error('Superseded by newer generation'));
          }
          activeJobKey = resolvedKey;
          jobEntry.key = resolvedKey;
          jobEntry.swipeKey = swipeKey;
          inFlightPhase2.set(resolvedKey, jobEntry);

          let snapshot: SwipeTrackerSnapshot;
          if (runRecord.plan.postTrackers.length === 0) {
            // Pre-only preset: preserve existing preValues on continue, or persist new Phase 1 preValues
            snapshot = {
              status: 'settled',
              values: { ...runRecord.preTrackerValues },
              preValues: { ...runRecord.preTrackerValues },
              contentHash,
              parentRef: runRecord.parentRef,
              updatedAt: new Date().toISOString(),
            };
          } else {
            const host = buildRuntimeHost({
              chatId: runRecord.chatId,
              characterId: runRecord.characterId,
              userId,
              doc: runRecord.plan.document,
              fallbackConnectionId: runRecord.connectionId,
              incomingMessages: toHistoryLlmMessages(chatMessages, messageId),
              phase: 2,
            });
            const p2 = await executePhase2(runRecord.plan, {
              chatId: runRecord.chatId,
              generationId: genId,
              messageId,
              swipeKey,
              replyText: swipeText,
              prevTrackers: runRecord.prevTrackers,
              phase1PreValues: runRecord.preTrackerValues,
              phase1NodeOutputs: runRecord.nodeOutputs,
              swipeNonce: `${genId}:${swipeKey}`,
              host,
              signal: controller.signal,
            });
            if (controller.signal.aborted) return;

            snapshot = {
              status: p2.status,
              values: p2.values,
              preValues: p2.preValues,
              ...(Object.keys(p2.errors).length > 0 ? { errors: p2.errors } : {}),
              contentHash,
              parentRef: runRecord.parentRef,
              updatedAt: new Date().toISOString(),
            };

            runRecord.trace.nodes.push(...p2.traceNodes);
            runRecord.trace.trackerUpdates = p2.values;
            pushTrace(runRecord.chatId, runRecord.trace, userId);
          }

          if (controller.signal.aborted) return;
          await persistSwipeSnapshot(runRecord.chatId, messageId, swipeKey, snapshot, userId);
        } catch (err) {
          if (!controller.signal.aborted) {
            spindle.toast.warning(
              `Dagger tracker update error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } finally {
          if (inFlightPhase2.get(activeJobKey)?.controller === controller) {
            inFlightPhase2.delete(activeJobKey);
          }
          if (inFlightPhase2.get(placeholderKey)?.controller === controller) {
            inFlightPhase2.delete(placeholderKey);
          }
          sendUI(
            { type: 'dagger:phase_progress', chatId: runRecord.chatId, phase: 2, state: 'idle', label: '' },
            userId,
          );
        }
      })();
      jobEntry.promise = jobPromise;
    }),
  );

  // 4) User-stopped streams (GENERATION_STOPPED)
  disposers.push(
    spindle.on('GENERATION_STOPPED', (payload: GenerationStoppedPayloadDTO) => {
      const p = payload as GenerationStoppedPayloadDTO & { userId?: string };
      const genId = p.generationId ?? latestPhase1ByChat.get(p.chatId);
      const activeGen = genId ? activeGenerations.get(genId) : undefined;
      if (genId) activeGenerations.delete(genId);
      if (!genId) return;
      const runRecord = phase1RunsByGen.get(genId);
      phase1RunsByGen.delete(genId);
      if (!runRecord) return;

      const userId = runRecord.userId ?? p.userId;
      sendUI(
        { type: 'dagger:phase_progress', chatId: runRecord.chatId, phase: 1, state: 'idle', label: '' },
        userId,
      );

      if (runRecord.plan.activeTrackers.length === 0) return;
      const messageId = activeGen?.targetMessageId;
      if (!messageId) return;

      void (async () => {
        const chatMessages = await getChatMessages(runRecord.chatId);
        const targetMsg = chatMessages.find((m) => m.id === messageId);
        if (!targetMsg) return;
        const swipeIdx = activeGen?.targetSwipeId ?? targetMsg.swipe_id ?? 0;
        const swipeText = getSwipeText(targetMsg, swipeIdx) || p.content || '';
        if (!swipeText.trim()) return;

        const combined: Record<string, unknown> = {
          ...runRecord.prevTrackers,
          ...runRecord.preTrackerValues,
        };
        const snapshot: SwipeTrackerSnapshot = {
          status: 'stopped',
          values: combined,
          preValues: { ...runRecord.preTrackerValues },
          contentHash: hashString(swipeText),
          parentRef: runRecord.parentRef,
          updatedAt: new Date().toISOString(),
        };
        await persistSwipeSnapshot(
          runRecord.chatId,
          messageId,
          getSwipeKey(targetMsg, swipeIdx),
          snapshot,
          userId,
        );
      })();
    }),
  );

  // 5) Deletion-only Phase 2 cancellation (NOT swipe navigation!)
  disposers.push(
    spindle.on('MESSAGE_SWIPED', (payload: MessageSwipedPayloadDTO) => {
      if (payload.action !== 'deleted') return;
      const msg = payload.message as unknown as ChatGetMessageDTO;
      const remainingKeys = new Set<string>();
      const swipesLen = Math.max(Array.isArray(msg.swipes) ? msg.swipes.length : 0, 1);
      for (let i = 0; i < swipesLen; i++) {
        remainingKeys.add(getSwipeKey(msg, i));
      }
      for (const job of inFlightPhase2.values()) {
        if (job.chatId === payload.chatId && job.messageId === msg.id && job.swipeKey) {
          if (job.swipeKey.startsWith('idx:')) {
            if (Number(job.swipeKey.slice(4)) === payload.swipeId) {
              job.controller.abort(new Error('Target swipe deleted'));
            }
          } else if (!remainingKeys.has(job.swipeKey)) {
            job.controller.abort(new Error('Target swipe deleted'));
          }
        }
      }
    }),
  );

  disposers.push(
    spindle.on('MESSAGE_DELETED', (rawPayload: unknown) => {
      if (!isPlainObject(rawPayload)) return;
      const msgId =
        typeof rawPayload.messageId === 'string'
          ? rawPayload.messageId
          : typeof rawPayload.id === 'string'
            ? rawPayload.id
            : isPlainObject(rawPayload.message) && typeof rawPayload.message.id === 'string'
              ? rawPayload.message.id
              : undefined;
      if (!msgId) return;
      for (const job of inFlightPhase2.values()) {
        if (job.messageId === msgId || job.parentMessageId === msgId) {
          job.controller.abort(new Error('Target or parent message deleted'));
        }
      }
    }),
  );

  disposers.push(
    spindle.on('MESSAGE_EDITED', (rawPayload: unknown) => {
      if (!isPlainObject(rawPayload)) return;
      const chatId = typeof rawPayload.chatId === 'string' ? rawPayload.chatId : undefined;
      const msgObj = isPlainObject(rawPayload.message) ? rawPayload.message : undefined;
      const msgId =
        typeof rawPayload.messageId === 'string'
          ? rawPayload.messageId
          : typeof rawPayload.id === 'string'
            ? rawPayload.id
            : typeof msgObj?.id === 'string'
              ? msgObj.id
              : undefined;
      if (!chatId || !msgId) return;
      if ((ownMetadataWriteCounts.get(`${chatId}|${msgId}`) ?? 0) > 0) return;

      memoCache.invalidateChat(chatId);
      // Push refreshed stale status to frontend immediately if this message has a Dagger snapshot
      if (msgObj) {
        const summary = toSummary(msgObj as unknown as ChatGetMessageDTO);
        if (summary) {
          sendUI({ type: 'dagger:trackers_updated', chatId, messageId: msgId, summary });
        }
      }
    }),
  );

  // 6) Frontend <-> Backend RPC
  const buildChatTrackers = async (
    chatId: string | null,
  ): Promise<Record<string, ChatMessageTrackersSummary>> => {
    if (!chatId) return {};
    try {
      const msgs = await getChatMessages(chatId);
      const out: Record<string, ChatMessageTrackersSummary> = {};
      for (const m of msgs) {
        const summary = toSummary(m);
        if (summary) out[m.id] = summary;
      }
      return out;
    } catch {
      return {};
    }
  };

  const listConnections = async (userId?: string): Promise<ConnectionSummary[]> => {
    try {
      const conns = await spindle.connections.list(userId);
      return conns.map((c) => ({
        id: c.id,
        name: c.name,
        provider: c.provider,
        model: c.model,
        isDefault: Boolean(c.is_default),
      }));
    } catch {
      return [];
    }
  };

  disposers.push(
    spindle.onFrontendMessage((raw: unknown, userId?: string) => {
      if (!isPlainObject(raw) || typeof raw.type !== 'string') return;
      const msg = raw as unknown as FrontendToBackendMessage;

      void (async () => {
        switch (msg.type) {
          case 'dagger:init':
          case 'dagger:get_chat_state': {
            const chatId = msg.chatId;
            const [connections, slotBindings, chatTrackers] = await Promise.all([
              listConnections(userId),
              loadSlotBindings(userId),
              buildChatTrackers(chatId),
            ]);
            sendUI(
              {
                type: 'dagger:state',
                chatId,
                connections,
                slotBindings,
                traces: chatId ? tracesByChat.get(chatId) ?? [] : [],
                chatTrackers,
              },
              userId,
            );
            break;
          }

          case 'dagger:validate_text': {
            let parsedDoc: unknown;
            try {
              parsedDoc = JSON.parse(msg.text);
            } catch {
              sendUI(
                {
                  type: 'dagger:validation_result',
                  requestId: msg.requestId,
                  ok: false,
                  diagnostics: [
                    {
                      severity: 'error',
                      code: 'PARSE_ERROR',
                      path: '$',
                      message: 'Backend validates JSON documents; parse YAML on the frontend or CLI first',
                    },
                  ],
                  slots: [],
                },
                userId,
              );
              return;
            }
            const res = validatePresetDocument(parsedDoc);
            const slots =
              isPlainObject(parsedDoc) && isPlainObject(parsedDoc.slots)
                ? Object.keys(parsedDoc.slots)
                : [];
            sendUI(
              {
                type: 'dagger:validation_result',
                requestId: msg.requestId,
                ok: res.ok,
                diagnostics: res.diagnostics,
                slots,
                ...(res.ok && isPlainObject(parsedDoc) ? { parsedDocument: parsedDoc } : {}),
              },
              userId,
            );
            break;
          }

          case 'dagger:set_slot_binding': {
            await writeMutex.run(`slot-bindings|${userId ?? '__default__'}`, async () => {
              const current = await loadSlotBindings(userId);
              if (msg.binding === null) {
                delete current[msg.slot];
              } else {
                current[msg.slot] = msg.binding;
              }
              await saveSlotBindings(current, userId);
              sendUI({ type: 'dagger:slot_bindings', slotBindings: current }, userId);
            });
            break;
          }

          case 'dagger:edit_tracker': {
            // Validate tracker FQN & value type against the active preset when available
            try {
              const active = await spindle.presets.getActive(msg.chatId, userId);
              if (active?.preset_id) {
                const preset = await spindle.presets.get(active.preset_id, userId);
                const daggerMeta = isPlainObject(preset?.metadata)
                  ? (preset.metadata as Record<string, unknown>).dagger
                  : undefined;
                const val = validatePresetDocument(daggerMeta);
                const trackerDecl = val.plan?.trackers.get(msg.trackerFqn);
                if (trackerDecl && !matchesPortType(msg.value, trackerDecl.decl.type)) {
                  spindle.toast.error(
                    `Invalid value for ${msg.trackerFqn}: expected type '${trackerDecl.decl.type}'`,
                  );
                  return;
                }
              }
            } catch {
              // Proceed if preset lookup unavailable
            }

            const msgs = await getChatMessages(msg.chatId);
            const target = msgs.find((m) => m.id === msg.messageId);
            if (!target) return;
            const swipeIdx = findSwipeIndexByKey(target, msg.swipeKey);
            const prevSnap = getDaggerMetadata(target)?.bySwipeDate?.[msg.swipeKey];
            const nextErrors = { ...(prevSnap?.errors ?? {}) };
            delete nextErrors[msg.trackerFqn];

            const nextSnap: SwipeTrackerSnapshot = {
              status: Object.keys(nextErrors).length > 0 ? 'partial' : 'manual',
              values: {
                ...(prevSnap?.values ?? {}),
                [msg.trackerFqn]: msg.value,
              },
              ...(prevSnap?.preValues ? { preValues: prevSnap.preValues } : {}),
              ...(Object.keys(nextErrors).length > 0 ? { errors: nextErrors } : {}),
              contentHash: hashString(getSwipeText(target, swipeIdx)),
              ...(prevSnap?.parentRef ? { parentRef: prevSnap.parentRef } : {}),
              updatedAt: new Date().toISOString(),
            };
            await persistSwipeSnapshot(msg.chatId, msg.messageId, msg.swipeKey, nextSnap, userId);
            break;
          }

          case 'dagger:rerun_trackers': {
            const jobKey = `${msg.chatId}|${msg.messageId}|${msg.swipeKey}`;
            const existing = inFlightPhase2.get(jobKey);
            if (existing) {
              existing.controller.abort(new Error('Superseded by manual tracker re-run'));
            }
            const controller = new AbortController();
            const jobEntry: InFlightPhase2Job = {
              key: jobKey,
              chatId: msg.chatId,
              messageId: msg.messageId,
              swipeKey: msg.swipeKey,
              controller,
              promise: Promise.resolve(),
            };
            inFlightPhase2.set(jobKey, jobEntry);

            const rerunPromise = (async () => {
              try {
                const active = await spindle.presets.getActive(msg.chatId, userId);
                const preset = active?.preset_id
                  ? await spindle.presets.get(active.preset_id, userId)
                  : null;
                const daggerMeta = isPlainObject(preset?.metadata)
                  ? (preset.metadata as Record<string, unknown>).dagger
                  : undefined;
                const val = validatePresetDocument(daggerMeta);
                if (!val.ok || !val.plan) {
                  spindle.toast.error('No valid active Dagger preset found for this chat.');
                  return;
                }
                const msgs = await getChatMessages(msg.chatId);
                const target = msgs.find((m) => m.id === msg.messageId);
                if (!target || controller.signal.aborted) return;

                const swipeIdx = findSwipeIndexByKey(target, msg.swipeKey);
                const prevSnap = getDaggerMetadata(target)?.bySwipeDate?.[msg.swipeKey];
                const prevRes = resolvePrevTrackers(msgs, val.plan, {
                  excludeTargetMessageId: target.id,
                  anchorParentRef: prevSnap?.parentRef,
                });
                jobEntry.parentMessageId = prevSnap?.parentRef?.messageId ?? prevRes.parentRef?.messageId;

                const swipeText = getSwipeText(target, swipeIdx);
                const charId = isPlainObject(target.extra) && typeof target.extra.character_id === 'string'
                  ? target.extra.character_id
                  : undefined;

                const host = buildRuntimeHost({
                  chatId: msg.chatId,
                  characterId: charId,
                  userId,
                  doc: val.plan.document,
                  incomingMessages: toHistoryLlmMessages(msgs, target.id),
                  phase: 2,
                });
                const p2 = await executePhase2(val.plan, {
                  chatId: msg.chatId,
                  messageId: msg.messageId,
                  swipeKey: msg.swipeKey,
                  replyText: swipeText,
                  prevTrackers: prevRes.prevTrackers,
                  phase1PreValues: prevSnap?.preValues,
                  swipeNonce: `rerun:${Date.now()}`,
                  host,
                  signal: controller.signal,
                });
                if (controller.signal.aborted) return;

                const nextSnap: SwipeTrackerSnapshot = {
                  status: p2.status,
                  values: p2.values,
                  preValues: p2.preValues,
                  ...(Object.keys(p2.errors).length > 0 ? { errors: p2.errors } : {}),
                  contentHash: hashString(swipeText),
                  parentRef: prevSnap?.parentRef ?? prevRes.parentRef,
                  updatedAt: new Date().toISOString(),
                };
                await persistSwipeSnapshot(msg.chatId, msg.messageId, msg.swipeKey, nextSnap, userId);
                spindle.toast.success('Dagger trackers updated.');
              } catch (err) {
                if (!controller.signal.aborted) {
                  spindle.toast.error(
                    `Failed to re-run trackers: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              } finally {
                if (inFlightPhase2.get(jobKey)?.controller === controller) {
                  inFlightPhase2.delete(jobKey);
                }
                sendUI(
                  { type: 'dagger:phase_progress', chatId: msg.chatId, phase: 2, state: 'idle', label: '' },
                  userId,
                );
              }
            })();
            jobEntry.promise = rerunPromise;
            break;
          }

          case 'dagger:stage_export': {
            try {
              const bytes = new TextEncoder().encode(msg.content);
              const staged = await spindle.files.create({
                fileName: msg.fileName,
                mimeType: 'text/yaml; charset=utf-8',
                size: bytes.byteLength,
                ...(userId ? { userId } : {}),
              });
              await spindle.files.writeChunk(staged.fileId, 0, bytes, userId);
              await spindle.files.finish(staged.fileId, userId);
              sendUI({ type: 'dagger:export_ready', requestId: msg.requestId, fileId: staged.fileId }, userId);
            } catch (err) {
              sendUI(
                {
                  type: 'dagger:export_ready',
                  requestId: msg.requestId,
                  error: err instanceof Error ? err.message : String(err),
                },
                userId,
              );
            }
            break;
          }
        }
      })();
    }),
  );

  return {
    dispose() {
      for (const d of disposers) {
        try {
          d();
        } catch {
          // ignore
        }
      }
      for (const job of inFlightPhase2.values()) {
        job.controller.abort(new Error('Dagger extension unloaded'));
      }
      inFlightPhase2.clear();
      memoCache.clear();
    },
    getTraces(chatId: string) {
      return tracesByChat.get(chatId) ?? [];
    },
  };
}
