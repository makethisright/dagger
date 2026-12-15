import { evalJsArrow } from './eval-js';
import type {
  DaggerPreset,
  FnNode,
  InferNode,
  LlmMessage,
  MessagesNode,
  NodeTrace,
  TemplateNode,
  TurnTrace,
} from './types';
import { indexPreset, parseRef } from './validate';

export interface InferRequest {
  nodeId: string;
  slot?: string;
  mode: 'text' | 'json';
  messages: LlmMessage[];
  schema?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  reasoning?: unknown;
  signal?: AbortSignal;
}

export type InferHandler = (req: InferRequest) => Promise<string>;

export interface LumiInputs {
  char?: string;
  user?: string;
  description?: string;
  personality?: string;
  scenario?: string;
  persona?: string;
  last_user_message?: string;
  world_info_text?: string;
  history?: LlmMessage[];
  [key: string]: unknown;
}

export interface ProgressEvent {
  nodeId: string;
  depth: number;
  status: 'waiting' | 'running' | 'done' | 'skipped' | 'error';
  parentId?: string;
}

export interface EvalOptions {
  preset: DaggerPreset;
  phase: 'phase1' | 'phase2';
  turnId: string;
  seed: string;
  lumi: LumiInputs;
  prevTrackers: Record<string, unknown>;
  replyText?: string;
  initialOutputs?: Map<string, unknown>;
  isDryRun?: boolean;
  signal?: AbortSignal;
  infer: InferHandler;
  onNodeStart?: (nodeId: string) => void;
  onProgress?: (event: ProgressEvent) => void;
}

export interface EvalResult {
  outputs: Map<string, unknown>;
  trace: TurnTrace;
}

function createRng(seed: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let state = h || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

export function interpolate(template: string, vars: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = vars[key];
    if (val === undefined || val === null) return '';
    return typeof val === 'string' ? val : String(val);
  });
}

function extractProp(val: unknown, prop?: string): unknown {
  if (!prop) {
    if (val && typeof val === 'object' && 'text' in (val as Record<string, unknown>)) {
      return (val as Record<string, unknown>).text;
    }
    return val;
  }
  if (val && typeof val === 'object') {
    return (val as Record<string, unknown>)[prop];
  }
  if (prop === 'text') return val;
  return undefined;
}

export function parseJsonLoose(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  return JSON.parse(candidate);
}

function buildFnContext(rng: () => number, seed: string) {
  return Object.freeze({
    seed,
    rand: () => rng(),
    chance: (p: number) => rng() < p,
    clamp: (n: number, min: number, max: number) => Math.min(max, Math.max(min, Number(n) || 0)),
    empty: (v: unknown) =>
      v === undefined ||
      v === null ||
      (typeof v === 'string' && v.trim() === '') ||
      (Array.isArray(v) && v.length === 0),
    compact: (arr: unknown[]) =>
      arr.filter((v) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')),
    join: (arr: unknown[], sep = '\n') => arr.map((v) => String(v)).join(sep),
  });
}

function evalFnNode(node: FnNode, inputs: Record<string, unknown>, rng: () => number, seed: string): unknown {
  return evalJsArrow(node.code, inputs, buildFnContext(rng, seed));
}

export async function evaluateTargets(targets: string[], opts: EvalOptions): Promise<EvalResult> {
  const { nodes } = indexPreset(opts.preset);
  const startedAt = Date.now();
  const rng = createRng(opts.seed);
  const outputs = new Map<string, unknown>(opts.initialOutputs);
  const inflight = new Map<string, Promise<unknown>>();
  const traceNodes: Record<string, NodeTrace> = {};
  const edgeSet = new Set<string>();
  const edges: Array<[string, string]> = [];

  const addEdge = (from: string, to: string) => {
    const key = `${from}->${to}`;
    if (!edgeSet.has(key)) {
      edgeSet.add(key);
      edges.push([from, to]);
    }
  };

  const resolveInput = async (
    rawRef: string,
    currentNs: string,
    consumerId: string,
    consumerDepth: number,
  ): Promise<unknown> => {
    const ref = parseRef(rawRef, currentNs);
    if (ref.kind === 'lumi') {
      addEdge(`lumi:${ref.key}`, consumerId);
      return opts.lumi[ref.key] ?? '';
    }
    if (ref.kind === 'reply') {
      addEdge('reply.text', consumerId);
      return opts.replyText ?? '';
    }
    if (ref.kind === 'tracker') {
      addEdge(`tracker:${ref.key}`, consumerId);
      return opts.prevTrackers[ref.key];
    }
    addEdge(ref.fqId, consumerId);
    const val = await evalNode(ref.fqId, consumerDepth + 1, consumerId);
    return extractProp(val, ref.prop);
  };

  const evalNode = (fqId: string, depth: number, parentId?: string): Promise<unknown> => {
    if (outputs.has(fqId)) return Promise.resolve(outputs.get(fqId));
    if (inflight.has(fqId)) return inflight.get(fqId)!;

    const p = (async () => {
      if (opts.signal?.aborted) {
        throw new Error('Dagger evaluation aborted');
      }
      const entry = nodes.get(fqId);
      if (!entry) throw new Error(`Unknown node '${fqId}'`);
      const { ns, node } = entry;
      const t0 = Date.now();

      // Probabilistic trigger check before evaluating expensive inputs
      if (typeof node.triggerChance === 'number' && node.triggerChance < 1) {
        const roll = createRng(`${opts.seed}:${fqId}`)();
        if (roll >= node.triggerChance) {
          const skipVal = node.skipValue ?? '';
          outputs.set(fqId, skipVal);
          traceNodes[fqId] = {
            id: fqId,
            kind: node.kind,
            inputs: {},
            output: skipVal,
            durationMs: Date.now() - t0,
            skipped: true,
          };
          opts.onProgress?.({ nodeId: fqId, depth, status: 'skipped', parentId });
          return skipVal;
        }
      }

      const inputEntries = Object.entries(node.inputs ?? {});
      if (inputEntries.length > 0) {
        opts.onProgress?.({ nodeId: fqId, depth, status: 'waiting', parentId });
      }

      // Resolve all inputs concurrently
      const resolvedPairs = await Promise.all(
        inputEntries.map(async ([k, rawRef]) => [k, await resolveInput(rawRef, ns, fqId, depth)] as const),
      );
      const resolvedInputs = Object.fromEntries(resolvedPairs);

      opts.onNodeStart?.(fqId);
      opts.onProgress?.({ nodeId: fqId, depth, status: 'running', parentId });

      try {
        let result: unknown;
        if (node.kind === 'template') {
          result = interpolate((node as TemplateNode).template, resolvedInputs);
        } else if (node.kind === 'fn') {
          result = evalFnNode(node as FnNode, resolvedInputs, rng, `${opts.seed}:${fqId}`);
        } else if (node.kind === 'messages') {
          result = buildMessages(node as MessagesNode, resolvedInputs, opts.lumi.history ?? []);
        } else if (node.kind === 'infer') {
          result = await runInferNode(fqId, node as InferNode, resolvedInputs, opts);
        }

        outputs.set(fqId, result);
        traceNodes[fqId] = {
          id: fqId,
          kind: node.kind,
          inputs: resolvedInputs,
          output: result,
          durationMs: Date.now() - t0,
        };
        opts.onProgress?.({ nodeId: fqId, depth, status: 'done', parentId });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (node.kind === 'infer' && node.onError === 'default') {
          const fb = node.fallback ?? '';
          outputs.set(fqId, fb);
          traceNodes[fqId] = {
            id: fqId,
            kind: node.kind,
            inputs: resolvedInputs,
            output: fb,
            durationMs: Date.now() - t0,
            error: msg,
          };
          opts.onProgress?.({ nodeId: fqId, depth, status: 'error', parentId });
          return fb;
        }
        if (node.kind === 'infer' && node.onError === 'mock' && node.mock !== undefined) {
          outputs.set(fqId, node.mock);
          traceNodes[fqId] = {
            id: fqId,
            kind: node.kind,
            inputs: resolvedInputs,
            output: node.mock,
            durationMs: Date.now() - t0,
            error: msg,
          };
          opts.onProgress?.({ nodeId: fqId, depth, status: 'error', parentId });
          return node.mock;
        }
        traceNodes[fqId] = {
          id: fqId,
          kind: node.kind,
          inputs: resolvedInputs,
          output: undefined,
          durationMs: Date.now() - t0,
          error: msg,
        };
        opts.onProgress?.({ nodeId: fqId, depth, status: 'error', parentId });
        throw err;
      }
    })();

    inflight.set(fqId, p);
    return p;
  };

  await Promise.all(targets.map((t) => evalNode(t, 0)));

  return {
    outputs,
    trace: {
      turnId: opts.turnId,
      phase: opts.phase,
      presetName: opts.preset.meta?.name,
      startedAt,
      durationMs: Date.now() - startedAt,
      nodes: traceNodes,
      edges,
    },
  };
}

function inferBlockLabel(block: { name?: string; content: string }, node: MessagesNode, fallback: string): string {
  if (block.name?.trim()) return block.name.trim();
  const singleVar = block.content.trim().match(/^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/);
  const raw = singleVar ? (node.inputs?.[singleVar[1]!] ?? singleVar[1]!) : fallback;
  const base = raw.split(':').pop()?.split('.')[0] || fallback;
  return base
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function buildMessages(
  node: MessagesNode,
  inputs: Record<string, unknown>,
  chatHistory: LlmMessage[],
): LlmMessage[] {
  const out: LlmMessage[] = [];
  (node.stable_prefix ?? []).forEach((block, i) => {
    const content = interpolate(block.content, inputs).trim();
    if (content) {
      out.push({
        role: block.role,
        content,
        __daggerLabel: inferBlockLabel(block, node, `Prefix ${i + 1}`),
      } as LlmMessage);
    }
  });
  if (node.history !== undefined) {
    const max = node.history.maxMessages;
    const slice = typeof max === 'number' && max > 0 ? chatHistory.slice(-max) : chatHistory;
    for (const m of slice) {
      out.push({ ...m, __isChatHistory: true } as LlmMessage);
    }
  }
  (node.volatile_suffix ?? []).forEach((block, i) => {
    const content = interpolate(block.content, inputs).trim();
    if (content) {
      out.push({
        role: block.role,
        content,
        __daggerLabel: inferBlockLabel(block, node, `Suffix ${i + 1}`),
      } as LlmMessage);
    }
  });
  return out;
}

async function runInferNode(
  fqId: string,
  node: InferNode,
  inputs: Record<string, unknown>,
  opts: EvalOptions,
): Promise<unknown> {
  if (opts.isDryRun) {
    return node.mock ?? node.fallback ?? (node.mode === 'json' ? {} : `[dry-run:${fqId}]`);
  }

  const mode = node.mode ?? 'text';
  const messages: LlmMessage[] = [];
  if (node.messages?.length) {
    for (const m of node.messages) {
      const content = interpolate(m.content, inputs).trim();
      if (content) messages.push({ role: m.role, content });
    }
  } else {
    if (node.systemPrompt) {
      const sys = interpolate(node.systemPrompt, inputs).trim();
      if (sys) messages.push({ role: 'system', content: sys });
    }
    const prompt = interpolate(node.prompt ?? '', inputs).trim();
    if (prompt) messages.push({ role: 'user', content: prompt });
  }

  if (mode === 'json' && node.schema) {
    const schemaNote = `\n\nRespond ONLY with a valid JSON object matching this schema:\n${JSON.stringify(node.schema)}`;
    const last = messages[messages.length - 1];
    if (last) {
      last.content += schemaNote;
    } else {
      messages.push({ role: 'user', content: schemaNote.trim() });
    }
  }

  const req: InferRequest = {
    nodeId: fqId,
    slot: node.slot,
    mode,
    messages,
    schema: node.schema,
    parameters: node.parameters,
    reasoning: node.reasoning,
    signal: opts.signal,
  };

  const firstRaw = await opts.infer(req);
  if (mode !== 'json') return firstRaw;

  try {
    return parseJsonLoose(firstRaw);
  } catch (firstErr) {
    // Single retry on invalid JSON
    const retryMessages: LlmMessage[] = [
      ...messages,
      { role: 'assistant', content: firstRaw },
      {
        role: 'user',
        content: `Your previous response was not valid JSON (${firstErr instanceof Error ? firstErr.message : String(firstErr)}). Return ONLY valid JSON.`,
      },
    ];
    const retryRaw = await opts.infer({ ...req, messages: retryMessages });
    return parseJsonLoose(retryRaw);
  }
}
