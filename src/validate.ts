import type { DaggerNode, DaggerPreset, TrackerDeclaration, ValidationResult } from './types';

export type ParsedRef =
  | { kind: 'lumi'; key: string }
  | { kind: 'reply'; prop: string }
  | { kind: 'tracker'; ns: string; id: string; key: string }
  | { kind: 'node'; ns: string; nodeId: string; fqId: string; prop?: string };

const VALID_KINDS = new Set(['template', 'fn', 'infer', 'messages']);

export function parseRef(raw: string, currentNs: string): ParsedRef {
  const ref = raw.trim();
  if (ref.startsWith('lumi:')) {
    return { kind: 'lumi', key: ref.slice('lumi:'.length) };
  }
  if (ref === 'reply' || ref.startsWith('reply.')) {
    return { kind: 'reply', prop: ref === 'reply' ? 'text' : ref.slice('reply.'.length) };
  }
  if (ref.startsWith('tracker:')) {
    const rest = ref.slice('tracker:'.length);
    const [nsAndId] = rest.split('.');
    const parts = nsAndId.split(':');
    const ns = parts.length === 2 ? parts[0]! : currentNs;
    const id = parts.length === 2 ? parts[1]! : parts[0]!;
    return { kind: 'tracker', ns, id, key: `${ns}:${id}` };
  }

  let ns = currentNs;
  let rest = ref;
  const colonIdx = ref.indexOf(':');
  if (colonIdx !== -1) {
    ns = ref.slice(0, colonIdx);
    rest = ref.slice(colonIdx + 1);
  }
  const dotIdx = rest.indexOf('.');
  const nodeId = dotIdx === -1 ? rest : rest.slice(0, dotIdx);
  const prop = dotIdx === -1 ? undefined : rest.slice(dotIdx + 1);
  return { kind: 'node', ns, nodeId, fqId: `${ns}:${nodeId}`, prop };
}

export function indexPreset(preset: DaggerPreset): {
  nodes: Map<string, { ns: string; id: string; node: DaggerNode }>;
  trackers: Map<string, { ns: string; id: string; tracker: TrackerDeclaration }>;
} {
  const nodes = new Map<string, { ns: string; id: string; node: DaggerNode }>();
  const trackers = new Map<string, { ns: string; id: string; tracker: TrackerDeclaration }>();

  for (const [modKey, mod] of Object.entries(preset.modules ?? {})) {
    const ns = mod.namespace || modKey;
    for (const [nodeId, node] of Object.entries(mod.nodes ?? {})) {
      nodes.set(`${ns}:${nodeId}`, { ns, id: nodeId, node });
    }
    for (const [trackerId, tracker] of Object.entries(mod.trackers ?? {})) {
      trackers.set(`${ns}:${trackerId}`, { ns, id: trackerId, tracker });
    }
  }
  return { nodes, trackers };
}

export function validatePreset(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['Preset must be an object'] };
  }
  const preset = input as DaggerPreset;
  if (preset.schemaVersion !== 1) {
    errors.push(`Unsupported schemaVersion: ${String((preset as any).schemaVersion)} (expected 1)`);
  }
  if (!preset.modules || typeof preset.modules !== 'object') {
    errors.push('Missing modules object');
    return { ok: false, errors };
  }
  if (!preset.entry?.reply?.messages) {
    errors.push('Missing entry.reply.messages');
  }

  const { nodes, trackers } = indexPreset(preset);

  // Check node kinds and input references
  const deps = new Map<string, string[]>();
  for (const [fqId, { ns, node }] of nodes) {
    if (!node || !VALID_KINDS.has(node.kind)) {
      errors.push(`Node '${fqId}' has invalid kind '${String((node as any)?.kind)}'`);
      continue;
    }
    if (node.kind === 'fn' && typeof node.code !== 'string') {
      errors.push(`fn node '${fqId}' is missing string 'code'`);
    }
    if (node.kind === 'template' && typeof node.template !== 'string') {
      errors.push(`template node '${fqId}' is missing string 'template'`);
    }
    if (node.kind === 'infer' && node.slot && preset.slots && !preset.slots[node.slot]) {
      errors.push(`infer node '${fqId}' references unknown slot '${node.slot}'`);
    }

    const nodeDeps: string[] = [];
    for (const [inputName, rawRef] of Object.entries(node.inputs ?? {})) {
      const ref = parseRef(rawRef, ns);
      if (ref.kind === 'node') {
        if (!nodes.has(ref.fqId)) {
          errors.push(`Node '${fqId}' input '${inputName}' references missing node '${ref.fqId}'`);
        } else {
          nodeDeps.push(ref.fqId);
        }
      } else if (ref.kind === 'tracker' && !trackers.has(ref.key)) {
        errors.push(`Node '${fqId}' input '${inputName}' references missing tracker '${ref.key}'`);
      }
    }
    deps.set(fqId, nodeDeps);
  }

  // Check entry.reply.messages
  if (preset.entry?.reply?.messages) {
    const entryRef = parseRef(preset.entry.reply.messages, '');
    if (entryRef.kind !== 'node' || !nodes.has(entryRef.fqId)) {
      errors.push(`entry.reply.messages references missing node '${preset.entry.reply.messages}'`);
    } else if (nodes.get(entryRef.fqId)!.node.kind !== 'messages') {
      errors.push(`entry.reply.messages '${entryRef.fqId}' must have kind 'messages'`);
    }
  }

  // Check tracker sinks
  for (const [tKey, { ns, tracker }] of trackers) {
    const sinkRef = parseRef(tracker.sink, ns);
    if (sinkRef.kind !== 'node' || !nodes.has(sinkRef.fqId)) {
      errors.push(`Tracker '${tKey}' sink references missing node '${tracker.sink}'`);
    }
  }

  // Cycle detection (3-color DFS: 0=unvisited, 1=visiting, 2=done)
  const color = new Map<string, number>();
  const stack: string[] = [];
  const visit = (id: string) => {
    color.set(id, 1);
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      const c = color.get(dep) ?? 0;
      if (c === 1) {
        const cycleStart = stack.indexOf(dep);
        errors.push(`Cycle detected: ${[...stack.slice(cycleStart), dep].join(' -> ')}`);
      } else if (c === 0) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const fqId of nodes.keys()) {
    if ((color.get(fqId) ?? 0) === 0) visit(fqId);
  }

  return { ok: errors.length === 0, errors };
}
