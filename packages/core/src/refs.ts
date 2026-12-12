import { IDENT_REGEX, type PortType } from './schema';

export type ParsedPortRef =
  | { kind: 'reply'; port: 'text' }
  | { kind: 'lumi'; source: string }
  | { kind: 'tracker'; namespace: string; name: string; stage: 'prev' | 'settled' }
  | { kind: 'node'; namespace: string; nodeId: string; port?: string };

/**
 * Parse a PortRef string into a structured reference.
 * If `defaultNamespace` is omitted (e.g. top-level `entry` or `bindings.overrides`),
 * node/tracker references MUST be fully qualified with a namespace.
 */
export function parsePortRef(
  raw: string,
  defaultNamespace?: string,
): { ref?: ParsedPortRef; error?: string } {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { error: 'Port reference must be a non-empty string' };
  }
  const ref = raw.trim();

  if (ref === 'reply.text') {
    return { ref: { kind: 'reply', port: 'text' } };
  }
  if (ref === 'reply' || ref.startsWith('reply.')) {
    return { error: `Invalid reply reference '${ref}' (only 'reply.text' is supported)` };
  }

  if (ref.startsWith('lumi:')) {
    const source = ref.slice('lumi:'.length);
    if (!IDENT_REGEX.test(source)) {
      return {
        error: `Invalid lumi source '${ref}' (use a known lumi:<source> or kind: 'macro' for raw macro templates)`,
      };
    }
    return { ref: { kind: 'lumi', source } };
  }

  if (ref.startsWith('tracker:')) {
    const rest = ref.slice('tracker:'.length);
    const parts = rest.split(':');
    let namespace: string;
    let nameAndStage: string;
    if (parts.length === 2) {
      namespace = parts[0]!;
      nameAndStage = parts[1]!;
    } else if (parts.length === 1) {
      if (!defaultNamespace) {
        return { error: `Tracker reference '${ref}' must include a namespace at top level` };
      }
      namespace = defaultNamespace;
      nameAndStage = parts[0]!;
    } else {
      return { error: `Malformed tracker reference '${ref}'` };
    }
    const dotParts = nameAndStage.split('.');
    if (dotParts.length !== 2) {
      return { error: `Tracker reference '${ref}' must end with '.prev' or '.settled'` };
    }
    const [name, stage] = dotParts;
    if (!IDENT_REGEX.test(namespace) || !IDENT_REGEX.test(name!)) {
      return { error: `Invalid identifier in tracker reference '${ref}'` };
    }
    if (stage !== 'prev' && stage !== 'settled') {
      return { error: `Tracker reference '${ref}' stage must be 'prev' or 'settled'` };
    }
    return { ref: { kind: 'tracker', namespace, name: name!, stage } };
  }

  // Node reference: [ns:]nodeId[.port]
  const colonParts = ref.split(':');
  let namespace: string;
  let nodeAndPort: string;
  if (colonParts.length === 2) {
    namespace = colonParts[0]!;
    nodeAndPort = colonParts[1]!;
  } else if (colonParts.length === 1) {
    if (!defaultNamespace) {
      return { error: `Node reference '${ref}' must be fully qualified ('ns:node') at top level` };
    }
    namespace = defaultNamespace;
    nodeAndPort = colonParts[0]!;
  } else {
    return { error: `Malformed port reference '${ref}'` };
  }

  const dotParts = nodeAndPort.split('.');
  if (dotParts.length > 2) {
    return { error: `Malformed node/port reference '${ref}'` };
  }
  const nodeId = dotParts[0]!;
  const port = dotParts[1];
  if (!IDENT_REGEX.test(namespace) || !IDENT_REGEX.test(nodeId)) {
    return { error: `Invalid identifier in port reference '${ref}'` };
  }
  if (port !== undefined && !IDENT_REGEX.test(port)) {
    return { error: `Invalid port name '${port}' in reference '${ref}'` };
  }
  return { ref: { kind: 'node', namespace, nodeId, port } };
}

export function isScalarTemplateType(type: PortType): boolean {
  return type === 'text' || type === 'number' || type === 'boolean';
}

/**
 * Extract all unescaped `{{key}}` placeholders from a template string.
 * Escaped `\{{` is treated as literal `{{` and ignored.
 */
export function extractTemplatePlaceholders(template: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < template.length) {
    if (template[i] === '\\' && template.slice(i + 1, i + 3) === '{{') {
      i += 3;
      continue;
    }
    if (template[i] === '{' && template[i + 1] === '{') {
      const end = template.indexOf('}}', i + 2);
      if (end === -1) break;
      keys.push(template.slice(i + 2, end).trim());
      i = end + 2;
      continue;
    }
    i++;
  }
  return keys;
}

/**
 * Single-pass template interpolation.
 * - Never re-scans interpolated values (prevents macro/template injection from LLM drafts).
 * - Unescapes `\{{` -> `{{`.
 * - Optionally collapses 3+ consecutive newlines left by empty sections into `\n\n`.
 */
export function renderTemplate(
  template: string,
  values: Record<string, unknown>,
  collapseEmptyLines = true,
): string {
  let out = '';
  let i = 0;
  while (i < template.length) {
    if (template[i] === '\\' && template.slice(i + 1, i + 3) === '{{') {
      out += '{{';
      i += 3;
      continue;
    }
    if (template[i] === '{' && template[i + 1] === '{') {
      const end = template.indexOf('}}', i + 2);
      if (end !== -1) {
        const key = template.slice(i + 2, end).trim();
        const raw = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : undefined;
        if (typeof raw === 'string') {
          out += raw;
        } else if (typeof raw === 'number' || typeof raw === 'boolean') {
          out += String(raw);
        } else if (raw !== undefined && raw !== null) {
          out += String(raw);
        }
        i = end + 2;
        continue;
      }
    }
    out += template[i]!;
    i++;
  }

  if (collapseEmptyLines) {
    out = out.replace(/\n{3,}/g, '\n\n');
  }
  return out;
}
