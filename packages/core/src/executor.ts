import { evaluateExpr } from './expr';
import { hashString, hashValue, seededRandom, truncateForTrace } from './hash';
import {
  defaultValueForPortType,
  isPlainObject,
  matchesPortType,
  validateAgainstJsonSchema,
} from './json-schema';
import { parsePortRef, renderTemplate, type ParsedPortRef } from './refs';
import type {
  ExprNode,
  HistoryBudgetConfig,
  InferenceNode,
  LlmMessage,
  MapNode,
  MessagesNode,
  NodeTraceEntry,
  SelectNode,
  TemplateNode,
  TurnTrace,
} from './schema';
import type { ExecutionPlan, ResolvedNode } from './validate';

export type NodeOutputs = Record<string, unknown>;

export interface InferenceRequest {
  nodeFqn: string;
  slot: string;
  mode: 'text' | 'structured';
  messages: LlmMessage[];
  reasoning: InferenceNode['reasoning'];
  parameters?: InferenceNode['parameters'];
  schema?: InferenceNode['schema'];
  structuredMode?: InferenceNode['structuredMode'];
  timeoutMs: number;
  signal: AbortSignal;
}

export interface InferenceResponse {
  text?: string;
  structured?: Record<string, unknown>;
  model?: string;
  usage?: { promptTokens?: number; completionTokens?: number };
}

export interface RuntimeHost {
  resolveLumiSource(source: string): Promise<unknown>;
  resolveMacro(template: string, commit: boolean): Promise<string>;
  runInference(req: InferenceRequest): Promise<InferenceResponse>;
  /**
   * Resolve a stable cache key (MUST encode both connectionId and model) plus optional
   * model name & context cap for a semantic slot.
   */
  describeSlot(slot: string): Promise<{ key: string; model?: string; maxContextTokens?: number }>;
  /** Count tokens for an array of messages against a target model (optional; falls back to chars/4) */
  countTokens?: (messages: LlmMessage[], model?: string) => Promise<number>;
  /** Optional progress callback for live UI ("Evaluating derivation: ns:node...") */
  onNodeProgress?: (event: {
    nodeFqn: string;
    phase: 1 | 2;
    state: 'running' | 'done' | 'cached' | 'skipped' | 'error';
    completedCount: number;
    totalEstimate: number;
  }) => void;
}

/** Marker error distinguishing upstream node failures so dependents don't re-apply `onError` or log duplicate errors. */
class UpstreamFailureError extends Error {
  constructor(
    public readonly originNodeFqn: string,
    public readonly causeError: unknown,
  ) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.name = 'UpstreamFailureError';
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error) {
    return err.name === 'AbortError' || /\baborted\b/i.test(err.message);
  }
  return false;
}

/** Bounded LRU memo cache for cross-swipe Phase 1 reuse. */
export class TurnMemoCache {
  private readonly store = new Map<string, { outputs: NodeOutputs; model?: string }>();

  constructor(private readonly maxEntries = 256) {}

  get(key: string): { outputs: NodeOutputs; model?: string } | undefined {
    const val = this.store.get(key);
    if (!val) return undefined;
    this.store.delete(key);
    this.store.set(key, val);
    return val;
  }

  set(key: string, value: { outputs: NodeOutputs; model?: string }): void {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, value);
    if (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
  }

  invalidateChat(chatId: string): void {
    const prefix = `${chatId}|`;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) this.store.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
  }
}

export interface Phase1Options {
  chatId: string;
  generationId?: string;
  presetHash: string;
  parentMessageId: string;
  parentSwipeKey: string;
  parentContentHash: string;
  swipeNonce?: string;
  isDryRun: boolean;
  /** Effective context budget from preset (max_context_length - max_tokens) */
  defaultMaxContextTokens?: number;
  /** Main chat model name for accurate token counting on reply messages */
  targetModel?: string;
  prevTrackers: Record<string, unknown>;
  memoCache?: TurnMemoCache;
  host: RuntimeHost;
  signal?: AbortSignal;
}

export interface Phase1Result {
  messages: LlmMessage[];
  parameters?: Record<string, unknown>;
  preTrackerValues: Record<string, unknown>;
  nodeOutputs: Map<string, NodeOutputs>;
  hadMockedInference: boolean;
  breakdownHints: Array<{ messageIndex: number; name: string }>;
  trace: TurnTrace;
}

export interface Phase2Options {
  chatId: string;
  generationId?: string;
  messageId?: string;
  swipeKey?: string;
  replyText: string;
  prevTrackers: Record<string, unknown>;
  phase1PreValues?: Record<string, unknown>;
  phase1NodeOutputs?: Map<string, NodeOutputs>;
  swipeNonce?: string;
  isDryRun?: boolean;
  defaultMaxContextTokens?: number;
  targetModel?: string;
  host: RuntimeHost;
  signal?: AbortSignal;
}

export interface Phase2Result {
  status: 'settled' | 'partial' | 'error';
  values: Record<string, unknown>;
  preValues: Record<string, unknown>;
  errors: Record<string, { message: string; nodeId: string; at: string }>;
  traceNodes: NodeTraceEntry[];
}

function estimateTokensFallback(messages: LlmMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content.length + 16;
  }
  return Math.ceil(chars / 4);
}

function buildCompletePortMap(rn: ResolvedNode, partial?: Record<string, unknown>): NodeOutputs {
  const out: NodeOutputs = {};
  for (const [k, pt] of Object.entries(rn.ports)) {
    if (k === 'raw' && rn.node.kind === 'inference') continue;
    if (partial && Object.prototype.hasOwnProperty.call(partial, k) && partial[k] !== undefined) {
      out[k] = partial[k];
    } else {
      out[k] = defaultValueForPortType(pt);
    }
  }
  if (rn.node.kind === 'inference' && rn.node.mode === 'structured') {
    out.raw = { ...out };
  }
  return out;
}

function defaultSkipOutputs(rn: ResolvedNode): NodeOutputs {
  const skipVal = rn.node.skipValue;
  if (rn.primaryPort) {
    const pt = rn.ports[rn.primaryPort]!;
    if (skipVal !== undefined && matchesPortType(skipVal, pt)) {
      return { [rn.primaryPort]: skipVal };
    }
    return { [rn.primaryPort]: defaultValueForPortType(pt) };
  }
  return buildCompletePortMap(rn, isPlainObject(skipVal) ? skipVal : undefined);
}

function mockOutputsForNode(rn: ResolvedNode): NodeOutputs {
  if (rn.node.kind === 'inference') {
    const inf = rn.node;
    if (inf.mode === 'text') {
      return { text: typeof inf.mock === 'string' ? inf.mock : `[mock:${rn.fqn}]` };
    }
    if (inf.mode === 'structured') {
      return buildCompletePortMap(rn, isPlainObject(inf.mock) ? inf.mock : undefined);
    }
  }
  return defaultSkipOutputs(rn);
}

function buildFallbackOutputs(rn: ResolvedNode, fallbackVal: unknown): NodeOutputs {
  if (rn.primaryPort) {
    const pt = rn.ports[rn.primaryPort]!;
    if (fallbackVal !== undefined && matchesPortType(fallbackVal, pt)) {
      return { [rn.primaryPort]: fallbackVal };
    }
    return { [rn.primaryPort]: defaultValueForPortType(pt) };
  }
  return buildCompletePortMap(rn, isPlainObject(fallbackVal) ? fallbackVal : undefined);
}

function defaultCachePolicy(rn: ResolvedNode): 'turn' | 'none' {
  // Never memoize committing macros across swipes (would skip side effects!)
  if (rn.node.kind === 'macro' && rn.node.commit === true) return 'none';
  if (rn.node.cache) return rn.node.cache;
  if (rn.node.kind === 'inference' && rn.node.mode === 'text') return 'none';
  return 'turn';
}

function truncateOutputs(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = truncateForTrace(v, 4096);
  }
  return out;
}

/**
 * Hysteresis history budgeting:
 * - When `cfg.maxTokens` is specified, it is the direct budget for the history slice itself.
 * - Otherwise, falls back to `defaultBudget - reserveTokens - fixedTokens`.
 * - Drops chunks of `chunkDropMessages` oldest messages so the history prefix stays cache-hot.
 */
async function budgetHistoryMessages(
  history: LlmMessage[],
  fixedMessages: LlmMessage[],
  cfg: HistoryBudgetConfig,
  defaultBudget: number | undefined,
  targetModel: string | undefined,
  countTokensFn?: (msgs: LlmMessage[], model?: string) => Promise<number>,
): Promise<LlmMessage[]> {
  let candidates = history;
  if (cfg.maxMessages !== undefined && cfg.maxMessages >= 0 && candidates.length > cfg.maxMessages) {
    candidates = candidates.slice(candidates.length - cfg.maxMessages);
  }
  if (candidates.length === 0) return candidates;

  const count = async (msgs: LlmMessage[]): Promise<number> => {
    if (countTokensFn) {
      try {
        return await countTokensFn(msgs, targetModel);
      } catch {
        return estimateTokensFallback(msgs);
      }
    }
    return estimateTokensFallback(msgs);
  };

  let available: number | undefined;
  if (cfg.maxTokens !== undefined && cfg.maxTokens > 0) {
    available = cfg.maxTokens;
  } else if (defaultBudget !== undefined && defaultBudget > 0) {
    const reserve = cfg.reserveTokens ?? 0;
    const fixedTokens = await count(fixedMessages);
    available = Math.max(0, defaultBudget - reserve - fixedTokens);
  }

  if (available === undefined) return candidates;
  if (available === 0) return candidates.slice(-1);

  const totalHistoryTokens = await count(candidates);
  if (totalHistoryTokens <= available) return candidates;

  let lo = 1;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const t = await count(candidates.slice(mid));
    if (t <= available) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  let dropCount = lo;
  const chunk = Math.max(1, cfg.chunkDropMessages ?? 6);
  if (chunk > 1 && dropCount < candidates.length) {
    const snapped = Math.ceil(dropCount / chunk) * chunk;
    dropCount = Math.min(snapped, Math.max(0, candidates.length - 1));
  }
  return candidates.slice(dropCount);
}

interface SharedEvaluatorConfig {
  phase: 1 | 2;
  plan: ExecutionPlan;
  chatId: string;
  isDryRun: boolean;
  defaultMaxContextTokens?: number;
  targetModel?: string;
  turnBaseSeed: string;
  swipeSeed: string;
  memoCache?: TurnMemoCache;
  presetHash?: string;
  parentMessageId?: string;
  parentSwipeKey?: string;
  parentContentHash?: string;
  host: RuntimeHost;
  signal: AbortSignal;
  onFailFastAbort?: (err: unknown) => void;
  resolveRef: (ref: ParsedPortRef) => Promise<unknown>;
  traceNodes: NodeTraceEntry[];
  nodeOutputs: Map<string, NodeOutputs>;
  totalEstimate: number;
  onMocked: () => void;
}

/**
 * Shared demand-driven node evaluator used by BOTH Phase 1 and Phase 2 so
 * `onError`, `triggerChance`, `messages` history budgeting, and structured schema
 * defaults behave identically across phases.
 */
function createNodeEvaluator(cfg: SharedEvaluatorConfig) {
  const inTurnPromises = new Map<string, Promise<NodeOutputs>>();
  let completedCount = 0;

  const evaluateNode = (fqn: string): Promise<NodeOutputs> => {
    const existing = inTurnPromises.get(fqn);
    if (existing) return existing;

    const promise = (async (): Promise<NodeOutputs> => {
      if (cfg.signal.aborted) {
        throw new Error('Turn execution aborted');
      }
      const rn = cfg.plan.nodes.get(fqn)!;
      const node = rn.node;
      const nodeStart = Date.now();
      const cachePolicy = cfg.phase === 1 ? defaultCachePolicy(rn) : 'none';
      const rngSeed =
        cachePolicy === 'turn' ? `${cfg.turnBaseSeed}:${fqn}` : `${cfg.swipeSeed}:${fqn}`;

      if (node.triggerChance !== undefined && node.triggerChance < 1) {
        const roll = seededRandom(`${rngSeed}:trigger`);
        if (roll >= node.triggerChance) {
          const outputs = defaultSkipOutputs(rn);
          cfg.nodeOutputs.set(fqn, outputs);
          completedCount++;
          cfg.host.onNodeProgress?.({
            nodeFqn: fqn,
            phase: cfg.phase,
            state: 'skipped',
            completedCount,
            totalEstimate: cfg.totalEstimate,
          });
          cfg.traceNodes.push({
            nodeId: fqn,
            phase: cfg.phase,
            status: 'skipped_chance',
            durationMs: Date.now() - nodeStart,
            outputs: truncateOutputs(outputs),
          });
          return outputs;
        }
      }

      cfg.host.onNodeProgress?.({
        nodeFqn: fqn,
        phase: cfg.phase,
        state: 'running',
        completedCount,
        totalEstimate: cfg.totalEstimate,
      });

      const resolveInputs = async (
        inputs?: Record<string, string>,
      ): Promise<Record<string, unknown>> => {
        const entries = Object.entries(inputs ?? {});
        const resolved = await Promise.all(
          entries.map(async ([k, rawRef]) => {
            const parsed = parsePortRef(rawRef, rn.namespace).ref!;
            return [k, await cfg.resolveRef(parsed)] as const;
          }),
        );
        return Object.fromEntries(resolved);
      };

      const finish = (
        outputs: NodeOutputs,
        status: NodeTraceEntry['status'],
        extra?: Partial<NodeTraceEntry>,
      ): NodeOutputs => {
        cfg.nodeOutputs.set(fqn, outputs);
        completedCount++;
        cfg.host.onNodeProgress?.({
          nodeFqn: fqn,
          phase: cfg.phase,
          state: status === 'cached' ? 'cached' : status === 'error' ? 'error' : 'done',
          completedCount,
          totalEstimate: cfg.totalEstimate,
        });
        cfg.traceNodes.push({
          nodeId: fqn,
          phase: cfg.phase,
          status,
          durationMs: Date.now() - nodeStart,
          outputs: truncateOutputs(outputs),
          ...extra,
        });
        return outputs;
      };

      try {
        switch (node.kind) {
          case 'template': {
            const n = node as TemplateNode;
            const inputs = await resolveInputs(n.inputs);
            const text = renderTemplate(n.template, inputs, n.collapseEmptyLines ?? true);
            return finish({ text }, 'ok', { inputs: truncateOutputs(inputs) });
          }

          case 'macro': {
            const memoKey =
              cachePolicy === 'turn' && cfg.memoCache
                ? `${cfg.chatId}|${cfg.presetHash}|${cfg.parentMessageId}|${cfg.parentSwipeKey}|${cfg.parentContentHash}|macro|${fqn}|${hashString(node.template)}`
                : undefined;
            if (memoKey) {
              const hit = cfg.memoCache!.get(memoKey);
              if (hit) return finish(hit.outputs, 'cached');
            }
            const commit = !cfg.isDryRun && node.commit === true;
            const text = await cfg.host.resolveMacro(node.template, commit);
            const outputs = { text };
            if (memoKey) cfg.memoCache!.set(memoKey, { outputs });
            return finish(outputs, 'ok');
          }

          case 'map': {
            const n = node as MapNode;
            const inputVal = await cfg.resolveRef(parsePortRef(n.input, rn.namespace).ref!);
            const key = String(inputVal);
            const value = Object.prototype.hasOwnProperty.call(n.cases, key)
              ? n.cases[key]
              : n.default;
            return finish({ value }, 'ok', { inputs: { input: truncateForTrace(inputVal) } });
          }

          case 'select': {
            const n = node as SelectNode;
            const selectorVal = await cfg.resolveRef(parsePortRef(n.on, rn.namespace).ref!);
            const key = String(selectorVal);
            const chosenRaw = Object.prototype.hasOwnProperty.call(n.cases, key)
              ? n.cases[key]!
              : n.default;
            const value = await cfg.resolveRef(parsePortRef(chosenRaw, rn.namespace).ref!);
            return finish({ value }, 'ok', {
              inputs: { on: truncateForTrace(selectorVal), chosen: chosenRaw },
            });
          }

          case 'expr': {
            const n = node as ExprNode;
            const inputs = await resolveInputs(n.inputs);
            if (n.outputs) {
              const out: NodeOutputs = {};
              for (const [k, spec] of Object.entries(n.outputs)) {
                const val = evaluateExpr(spec.expr, { env: inputs, rngSeed: `${rngSeed}:${k}` });
                if (!matchesPortType(val, spec.type)) {
                  throw new Error(
                    `Expression output '${fqn}.${k}' evaluated to incompatible type (expected '${spec.type}')`,
                  );
                }
                out[k] = val;
              }
              return finish(out, 'ok', { inputs: truncateOutputs(inputs) });
            }
            const val = evaluateExpr(n.expr!, { env: inputs, rngSeed });
            if (!matchesPortType(val, n.outputType!)) {
              throw new Error(
                `Expression '${fqn}' evaluated to incompatible type (expected '${n.outputType}', got ${typeof val})`,
              );
            }
            return finish({ value: val }, 'ok', { inputs: truncateOutputs(inputs) });
          }

          case 'messages': {
            const n = node as MessagesNode;
            const [inputs, historyRaw] = await Promise.all([
              resolveInputs(n.inputs),
              n.budgeted_history
                ? cfg.resolveRef(parsePortRef(n.budgeted_history.source, rn.namespace).ref!)
                : Promise.resolve([]),
            ]);

            const prefixMsgs: LlmMessage[] = (n.stable_prefix ?? [])
              .map((b) => ({
                role: b.role,
                content: renderTemplate(b.content, inputs, true).trim(),
                ...(b.name ? { name: b.name } : {}),
              }))
              .filter((m) => m.content.length > 0);

            const suffixMsgs: LlmMessage[] = (n.volatile_suffix ?? [])
              .map((b) => ({
                role: b.role,
                content: renderTemplate(b.content, inputs, true).trim(),
                ...(b.name ? { name: b.name } : {}),
              }))
              .filter((m) => m.content.length > 0);

            let historyMsgs: LlmMessage[] = Array.isArray(historyRaw)
              ? (historyRaw as LlmMessage[])
              : [];

            if (n.budgeted_history) {
              historyMsgs = await budgetHistoryMessages(
                historyMsgs,
                [...prefixMsgs, ...suffixMsgs],
                n.budgeted_history,
                cfg.defaultMaxContextTokens,
                cfg.targetModel,
                cfg.host.countTokens,
              );
            }

            const messages: LlmMessage[] = [...prefixMsgs, ...historyMsgs, ...suffixMsgs];
            return finish({ messages }, 'ok', { inputs: truncateOutputs(inputs) });
          }

          case 'inference': {
            const n = node as InferenceNode;
            const slotInfo = await cfg.host.describeSlot(n.slot);
            const [inputs, rawMessages] = await Promise.all([
              resolveInputs(n.inputs),
              n.messages
                ? cfg.resolveRef(parsePortRef(n.messages, rn.namespace).ref!)
                : Promise.resolve(undefined),
            ]);

            let reqMessages: LlmMessage[];
            if (rawMessages !== undefined) {
              reqMessages = rawMessages as LlmMessage[];
            } else {
              reqMessages = [];
              if (n.systemPrompt) {
                const sys = renderTemplate(n.systemPrompt, inputs, true).trim();
                if (sys) reqMessages.push({ role: 'system', content: sys });
              }
              reqMessages.push({
                role: 'user',
                content: renderTemplate(n.prompt ?? '', inputs, true).trim(),
              });
            }

            const memoKey =
              cachePolicy === 'turn' && cfg.memoCache
                ? `${cfg.chatId}|${cfg.presetHash}|${cfg.parentMessageId}|${cfg.parentSwipeKey}|${cfg.parentContentHash}|${slotInfo.key}|${fqn}|${hashValue({ mode: n.mode, structuredMode: n.structuredMode ?? 'auto', reqMessages, parameters: n.parameters, reasoning: n.reasoning, schema: n.schema })}`
                : undefined;

            if (memoKey) {
              const hit = cfg.memoCache!.get(memoKey);
              if (hit) {
                return finish(hit.outputs, 'cached', {
                  slot: n.slot,
                  model: hit.model ?? slotInfo.model,
                });
              }
            }

            if (cfg.isDryRun) {
              cfg.onMocked();
              return finish(mockOutputsForNode(rn), 'mocked', {
                slot: n.slot,
                model: slotInfo.model,
                inputs: truncateOutputs(inputs),
              });
            }

            const timeoutMs =
              n.timeoutMs ?? cfg.plan.document.runtime?.defaultNodeTimeoutMs ?? 30_000;
            const resp = await cfg.host.runInference({
              nodeFqn: fqn,
              slot: n.slot,
              mode: n.mode as 'text' | 'structured',
              messages: reqMessages,
              reasoning: n.reasoning ?? 'off',
              parameters: n.parameters,
              schema: n.schema,
              structuredMode: n.structuredMode ?? 'auto',
              timeoutMs,
              signal: cfg.signal,
            });

            let outputs: NodeOutputs;
            if (n.mode === 'structured') {
              const obj = resp.structured;
              if (!obj || !isPlainObject(obj)) {
                throw new Error(`Structured inference '${fqn}' did not return a JSON object`);
              }
              const schemaErrors = n.schema ? validateAgainstJsonSchema(obj, n.schema) : [];
              if (schemaErrors.length > 0) {
                throw new Error(
                  `Structured inference '${fqn}' failed schema validation: ${schemaErrors.join('; ')}`,
                );
              }
              // Fill optional omitted properties with typed zero defaults so no port is ever undefined
              outputs = buildCompletePortMap(rn, obj);
            } else {
              outputs = { text: resp.text ?? '' };
            }

            if (memoKey) {
              cfg.memoCache!.set(memoKey, { outputs, model: resp.model ?? slotInfo.model });
            }

            return finish(outputs, 'ok', {
              slot: n.slot,
              model: resp.model ?? slotInfo.model,
              usage: resp.usage,
              inputs: truncateOutputs(inputs),
            });
          }
        }
      } catch (err) {
        // Never swallow user cancellation or upstream propagated failures!
        if (cfg.signal.aborted || isAbortError(err)) {
          throw err;
        }
        if (err instanceof UpstreamFailureError) {
          throw err;
        }

        const errMsg = err instanceof Error ? err.message : String(err);
        const defaultPolicy =
          cfg.phase === 1 && !cfg.plan.replyAncestors.has(fqn) ? 'default' : 'fail';
        const policy = node.onError ?? defaultPolicy;

        if (policy === 'mock') {
          cfg.onMocked();
          return finish(mockOutputsForNode(rn), 'error', {
            error: `${errMsg} (recovered via onError: mock)`,
          });
        }
        if (policy === 'default') {
          return finish(buildFallbackOutputs(rn, node.fallback), 'error', {
            error: `${errMsg} (recovered via onError: default)`,
          });
        }

        cfg.traceNodes.push({
          nodeId: fqn,
          phase: cfg.phase,
          status: 'error',
          durationMs: Date.now() - nodeStart,
          error: errMsg,
        });
        cfg.host.onNodeProgress?.({
          nodeFqn: fqn,
          phase: cfg.phase,
          state: 'error',
          completedCount,
          totalEstimate: cfg.totalEstimate,
        });
        cfg.onFailFastAbort?.(err);
        throw new UpstreamFailureError(fqn, err);
      }
    })();

    inTurnPromises.set(fqn, promise);
    return promise;
  };

  return evaluateNode;
}

/**
 * Execute Phase 1 (pre-reply prompt assembly + Phase 1 trackers).
 */
export async function executePhase1(
  plan: ExecutionPlan,
  opts: Phase1Options,
): Promise<Phase1Result> {
  const startedAtMs = Date.now();
  const turnController = new AbortController();
  const onParentAbort = () => turnController.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) turnController.abort(opts.signal.reason);
    else opts.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const traceNodes: NodeTraceEntry[] = [];
  const nodeOutputs = new Map<string, NodeOutputs>();
  const lumiMemo = new Map<string, Promise<unknown>>();
  const preTrackerPromises = new Map<string, Promise<unknown>>();
  let hadMockedInference = false;

  const turnBaseSeed = hashString(
    `${opts.chatId}|${opts.parentMessageId}|${opts.parentSwipeKey}|${opts.parentContentHash}`,
  );
  const swipeSeed = hashString(`${turnBaseSeed}|${opts.swipeNonce ?? '0'}`);

  const resolveLumi = (source: string): Promise<unknown> => {
    let p = lumiMemo.get(source);
    if (!p) {
      p = opts.host.resolveLumiSource(source);
      lumiMemo.set(source, p);
    }
    return p;
  };

  let evaluateNode!: (fqn: string) => Promise<NodeOutputs>;

  const resolveRef = async (ref: ParsedPortRef): Promise<unknown> => {
    if (ref.kind === 'lumi') return resolveLumi(ref.source);
    if (ref.kind === 'reply') {
      throw new Error("Internal error: 'reply.text' cannot be resolved in Phase 1");
    }
    if (ref.kind === 'tracker') {
      const fqn = `${ref.namespace}:${ref.name}`;
      if (ref.stage === 'prev') {
        return fqn in opts.prevTrackers
          ? opts.prevTrackers[fqn]
          : plan.trackers.get(fqn)?.decl.initial;
      }
      return evaluatePreTracker(fqn);
    }
    const fqn = `${ref.namespace}:${ref.nodeId}`;
    const outputs = await evaluateNode(fqn);
    const rn = plan.nodes.get(fqn)!;
    const port = ref.port ?? rn.primaryPort!;
    return outputs[port];
  };

  const evaluatePreTracker = (fqn: string): Promise<unknown> => {
    let p = preTrackerPromises.get(fqn);
    if (!p) {
      const tr = plan.trackers.get(fqn)!;
      p = resolveRef(tr.sinkRef).then((val) => {
        if (!matchesPortType(val, tr.decl.type)) {
          throw new Error(
            `Pre-tracker '${fqn}' received value incompatible with declared type '${tr.decl.type}'`,
          );
        }
        return val;
      });
      preTrackerPromises.set(fqn, p);
    }
    return p;
  };

  evaluateNode = createNodeEvaluator({
    phase: 1,
    plan,
    chatId: opts.chatId,
    isDryRun: opts.isDryRun,
    defaultMaxContextTokens: opts.defaultMaxContextTokens,
    targetModel: opts.targetModel,
    turnBaseSeed,
    swipeSeed,
    memoCache: opts.memoCache,
    presetHash: opts.presetHash,
    parentMessageId: opts.parentMessageId,
    parentSwipeKey: opts.parentSwipeKey,
    parentContentHash: opts.parentContentHash,
    host: opts.host,
    signal: turnController.signal,
    onFailFastAbort: (err) => turnController.abort(err),
    resolveRef,
    traceNodes,
    nodeOutputs,
    totalEstimate: Math.max(1, plan.phase1Nodes.size),
    onMocked: () => {
      hadMockedInference = true;
    },
  });

  try {
    const [replyMessagesRaw, replyParamsRaw, preEntries] = await Promise.all([
      resolveRef(plan.replyMessagesRef),
      plan.replyParametersRef ? resolveRef(plan.replyParametersRef) : Promise.resolve(undefined),
      Promise.all(
        plan.preTrackers.map(async (fqn) => [fqn, await evaluatePreTracker(fqn)] as const),
      ),
    ]);

    const messages = (replyMessagesRaw as LlmMessage[]) ?? [];
    const parameters = isPlainObject(replyParamsRaw) ? replyParamsRaw : undefined;
    const preTrackerValues = Object.fromEntries(preEntries);

    const estSuffix = hadMockedInference ? ' [estimated]' : '';
    const breakdownHints = messages.map((m, idx) => ({
      messageIndex: idx,
      name: m.__isChatHistory ? `Dagger History${estSuffix}` : `Dagger (${m.role})${estSuffix}`,
    }));

    const trace: TurnTrace = {
      id: opts.generationId ?? `turn-${startedAtMs}`,
      chatId: opts.chatId,
      generationId: opts.generationId,
      startedAt: new Date(startedAtMs).toISOString(),
      durationMs: Date.now() - startedAtMs,
      isDryRun: opts.isDryRun,
      cacheWarnings: [...plan.cacheWarnings],
      nodes: traceNodes,
      trackerUpdates: Object.keys(preTrackerValues).length > 0 ? preTrackerValues : undefined,
    };

    return {
      messages,
      parameters,
      preTrackerValues,
      nodeOutputs,
      hadMockedInference,
      breakdownHints,
      trace,
    };
  } finally {
    opts.signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Execute Phase 2 (post-reply trackers).
 * Reuses Phase 1 node outputs directly and NEVER re-executes Phase 1 nodes!
 */
export async function executePhase2(
  plan: ExecutionPlan,
  opts: Phase2Options,
): Promise<Phase2Result> {
  const traceNodes: NodeTraceEntry[] = [];
  const nodeOutputs = new Map<string, NodeOutputs>();
  const lumiMemo = new Map<string, Promise<unknown>>();
  const postTrackerPromises = new Map<string, Promise<unknown>>();
  const preValues: Record<string, unknown> = { ...(opts.phase1PreValues ?? {}) };

  const turnBaseSeed = hashString(
    `${opts.chatId}|phase2|${opts.messageId ?? ''}|${opts.swipeKey ?? ''}|${opts.generationId ?? ''}`,
  );
  const swipeSeed = hashString(`${turnBaseSeed}|${opts.swipeNonce ?? '0'}`);

  const resolveLumi = (source: string): Promise<unknown> => {
    let p = lumiMemo.get(source);
    if (!p) {
      p = opts.host.resolveLumiSource(source);
      lumiMemo.set(source, p);
    }
    return p;
  };

  let evaluateNode!: (fqn: string) => Promise<NodeOutputs>;

  const resolveRef = async (ref: ParsedPortRef): Promise<unknown> => {
    if (ref.kind === 'reply') return opts.replyText;
    if (ref.kind === 'lumi') return resolveLumi(ref.source);
    if (ref.kind === 'tracker') {
      const fqn = `${ref.namespace}:${ref.name}`;
      if (ref.stage === 'prev') {
        return fqn in opts.prevTrackers
          ? opts.prevTrackers[fqn]
          : plan.trackers.get(fqn)?.decl.initial;
      }
      const tr = plan.trackers.get(fqn)!;
      if (tr.decl.phase === 'pre') {
        if (fqn in preValues) return preValues[fqn];
        return fqn in opts.prevTrackers ? opts.prevTrackers[fqn] : tr.decl.initial;
      }
      return evaluatePostTracker(fqn);
    }

    const fqn = `${ref.namespace}:${ref.nodeId}`;
    const rn = plan.nodes.get(fqn)!;
    const port = ref.port ?? rn.primaryPort!;
    // CRITICAL: Phase 2 reads Phase 1 outputs from Run Record and NEVER re-executes Phase 1 nodes!
    if (plan.phase1Nodes.has(fqn)) {
      const fromPhase1 = opts.phase1NodeOutputs?.get(fqn);
      if (fromPhase1 !== undefined) return fromPhase1[port];
      return defaultSkipOutputs(rn)[port];
    }
    const outputs = await evaluateNode(fqn);
    return outputs[port];
  };

  const evaluatePostTracker = (fqn: string): Promise<unknown> => {
    let p = postTrackerPromises.get(fqn);
    if (!p) {
      const tr = plan.trackers.get(fqn)!;
      p = resolveRef(tr.sinkRef);
      postTrackerPromises.set(fqn, p);
    }
    return p;
  };

  const signal = opts.signal ?? new AbortController().signal;

  evaluateNode = createNodeEvaluator({
    phase: 2,
    plan,
    chatId: opts.chatId,
    isDryRun: opts.isDryRun === true,
    defaultMaxContextTokens: opts.defaultMaxContextTokens,
    targetModel: opts.targetModel,
    turnBaseSeed,
    swipeSeed,
    host: opts.host,
    signal,
    resolveRef,
    traceNodes,
    nodeOutputs,
    totalEstimate: Math.max(1, plan.phase2OnlyNodes.size),
    onMocked: () => {},
  });

  const values: Record<string, unknown> = { ...preValues };
  const errors: Record<string, { message: string; nodeId: string; at: string }> = {};

  await Promise.all(
    plan.postTrackers.map(async (fqn) => {
      const tr = plan.trackers.get(fqn)!;
      try {
        const val = await evaluatePostTracker(fqn);
        if (!matchesPortType(val, tr.decl.type)) {
          throw new Error(`Tracker '${fqn}' received value not matching '${tr.decl.type}'`);
        }
        values[fqn] = val;
      } catch (err) {
        const originFqn = err instanceof UpstreamFailureError ? err.originNodeFqn : tr.decl.sink;
        const msg = err instanceof Error ? err.message : String(err);
        values[fqn] = fqn in opts.prevTrackers ? opts.prevTrackers[fqn] : tr.decl.initial;
        errors[fqn] = {
          message: msg,
          nodeId: originFqn,
          at: new Date().toISOString(),
        };
      }
    }),
  );

  const errCount = Object.keys(errors).length;
  const totalPost = plan.postTrackers.length;
  const status: Phase2Result['status'] =
    errCount === 0
      ? 'settled'
      : errCount < totalPost || Object.keys(preValues).length > 0
        ? 'partial'
        : 'error';

  return {
    status,
    values,
    preValues,
    errors,
    traceNodes,
  };
}
