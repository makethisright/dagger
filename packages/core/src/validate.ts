import { collectExprReferences, parseExpr } from './expr';
import {
  isPlainObject,
  jsonSchemaPropertyToPortType,
  matchesPortType,
  validateAgainstJsonSchema,
  validateJsonSchemaDefinition,
} from './json-schema';
import {
  extractTemplatePlaceholders,
  isScalarTemplateType,
  parsePortRef,
  type ParsedPortRef,
} from './refs';
import {
  DYNAMIC_LUMI_SOURCES,
  IDENT_REGEX,
  LUMI_SOURCE_TYPES,
  RESERVED_NAMESPACES,
  VALID_PORT_TYPES,
  type DaggerNode,
  type DaggerPresetDocument,
  type Diagnostic,
  type ExprNode,
  type InferenceNode,
  type MapNode,
  type MessagesNode,
  type PortType,
  type SelectNode,
  type TemplateNode,
  type TrackerDeclaration,
} from './schema';

export interface ResolvedNode {
  fqn: string; // "ns:nodeId"
  namespace: string;
  moduleId: string;
  nodeId: string;
  node: DaggerNode;
  ports: Record<string, PortType>;
  primaryPort?: string;
}

export interface ResolvedTracker {
  fqn: string; // "ns:trackerName"
  namespace: string;
  moduleId: string;
  name: string;
  decl: TrackerDeclaration;
  sinkRef: ParsedPortRef;
}

export interface ExecutionPlan {
  document: DaggerPresetDocument;
  nodes: Map<string, ResolvedNode>;
  trackers: Map<string, ResolvedTracker>;
  activeTrackers: string[];
  preTrackers: string[];
  postTrackers: string[];
  replyMessagesRef: ParsedPortRef;
  replyParametersRef?: ParsedPortRef;
  nodeDeps: Map<string, ParsedPortRef[]>;
  /** Nodes transitively required by entry.reply.{messages, parameters} (default onError: 'fail') */
  replyAncestors: Set<string>;
  /** All nodes reachable from Phase 1 roots (reply + pre trackers) */
  phase1Nodes: Set<string>;
  /** Nodes reachable from Phase 2 roots (excluding nodes already in Phase 1) */
  phase2OnlyNodes: Set<string>;
  cacheWarnings: string[];
}

export interface ValidationResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  plan?: ExecutionPlan;
}

function isValidIdent(s: unknown): s is string {
  return typeof s === 'string' && IDENT_REGEX.test(s);
}

function isReservedNamespace(ns: string): boolean {
  return (RESERVED_NAMESPACES as readonly string[]).includes(ns);
}

function computeNodePorts(
  node: DaggerNode,
  path: string,
  diags: Diagnostic[],
): { ports: Record<string, PortType>; primaryPort?: string } {
  switch (node.kind) {
    case 'template':
    case 'macro':
      return { ports: { text: 'text' }, primaryPort: 'text' };
    case 'messages':
      return { ports: { messages: 'messages' }, primaryPort: 'messages' };
    case 'map':
      return { ports: { value: node.outputType }, primaryPort: 'value' };
    case 'select':
      return { ports: { value: node.outputType }, primaryPort: 'value' };
    case 'expr': {
      if (isPlainObject(node.outputs) && Object.keys(node.outputs).length > 0) {
        const ports: Record<string, PortType> = {};
        for (const [k, spec] of Object.entries(node.outputs)) {
          if (isPlainObject(spec) && VALID_PORT_TYPES.has(spec.type as PortType)) {
            ports[k] = spec.type as PortType;
          }
        }
        return { ports };
      }
      const outType = node.outputType ?? 'json';
      return { ports: { value: outType }, primaryPort: 'value' };
    }
    case 'inference': {
      if (node.mode === 'text') {
        return { ports: { text: 'text' }, primaryPort: 'text' };
      }
      if (node.mode === 'structured') {
        const ports: Record<string, PortType> = { raw: 'json' };
        if (isPlainObject(node.schema) && isPlainObject(node.schema.properties)) {
          for (const [propName, propSchema] of Object.entries(node.schema.properties)) {
            if (!isValidIdent(propName)) {
              diags.push({
                severity: 'error',
                code: 'INVALID_SCHEMA_PROPERTY',
                path: `${path}.schema.properties.${propName}`,
                message: `Schema property '${propName}' must match ${IDENT_REGEX.source}`,
              });
              continue;
            }
            if (propName === 'raw') {
              diags.push({
                severity: 'error',
                code: 'RESERVED_SCHEMA_PROPERTY',
                path: `${path}.schema.properties.raw`,
                message: `Schema property 'raw' is reserved for the full structured JSON port`,
              });
              continue;
            }
            if (!isPlainObject(propSchema)) continue;
            ports[propName] = jsonSchemaPropertyToPortType(propSchema);
          }
        }
        return { ports };
      }
      const ports: Record<string, PortType> = {};
      if (isPlainObject(node.questions)) {
        for (const [qName, q] of Object.entries(node.questions)) {
          if (isPlainObject(q)) {
            ports[qName] = q.kind === 'score' ? 'number' : 'text';
          }
        }
      }
      return { ports };
    }
  }
}

function validateTypedValueForNode(
  value: unknown,
  rn: ResolvedNode,
  fieldPath: string,
  code: string,
  diags: Diagnostic[],
): void {
  if (value === undefined) return;
  if (rn.primaryPort) {
    const pt = rn.ports[rn.primaryPort]!;
    if (!matchesPortType(value, pt)) {
      diags.push({
        severity: 'error',
        code,
        path: fieldPath,
        message: `Value does not match node output type '${pt}'`,
      });
    }
    return;
  }
  if (!isPlainObject(value)) {
    diags.push({
      severity: 'error',
      code,
      path: fieldPath,
      message: `Multi-port node '${rn.fqn}' requires an object value for ${fieldPath}`,
    });
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === 'raw' && rn.node.kind === 'inference') continue;
    const pt = rn.ports[k];
    if (!pt) {
      diags.push({
        severity: 'error',
        code,
        path: `${fieldPath}.${k}`,
        message: `Unknown port '${k}' on node '${rn.fqn}'`,
      });
      continue;
    }
    if (!matchesPortType(v, pt)) {
      diags.push({
        severity: 'error',
        code,
        path: `${fieldPath}.${k}`,
        message: `Port '${k}' value does not match expected type '${pt}'`,
      });
    }
  }
}

export function validatePresetDocument(raw: unknown): ValidationResult {
  const diags: Diagnostic[] = [];
  const err = (code: string, path: string, message: string) =>
    diags.push({ severity: 'error', code, path, message });
  const warn = (code: string, path: string, message: string) =>
    diags.push({ severity: 'warning', code, path, message });

  if (!isPlainObject(raw)) {
    err('INVALID_DOCUMENT', '$', 'Preset document must be an object');
    return { ok: false, diagnostics: diags };
  }

  if (raw.schemaVersion !== 1) {
    err('UNSUPPORTED_SCHEMA_VERSION', '$.schemaVersion', `Expected schemaVersion: 1, got ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.enabled !== 'boolean') {
    err('INVALID_ENABLED', '$.enabled', '`enabled` must be a boolean');
  }
  if (!isPlainObject(raw.modules) || Object.keys(raw.modules).length === 0) {
    err('MISSING_MODULES', '$.modules', '`modules` must be a non-empty object');
    return { ok: false, diagnostics: diags };
  }
  if (!isPlainObject(raw.entry) || !isPlainObject(raw.entry.reply)) {
    err('MISSING_ENTRY', '$.entry.reply', '`entry.reply` is required');
    return { ok: false, diagnostics: diags };
  }

  const doc = raw as unknown as DaggerPresetDocument;

  // Validate deferred v1.1 fields clearly
  if (doc.bindings !== undefined && !isPlainObject(doc.bindings)) {
    err('INVALID_BINDINGS', '$.bindings', '`bindings` must be an object');
  } else {
    if (doc.bindings?.overrides && Object.keys(doc.bindings.overrides).length > 0) {
      err('DEFERRED_FEATURE', '$.bindings.overrides', '`bindings.overrides` is reserved in schemaVersion 1 and will be enabled in v1.1');
    }
    if (doc.bindings?.resolveShims && Object.keys(doc.bindings.resolveShims).length > 0) {
      err('DEFERRED_FEATURE', '$.bindings.resolveShims', '`bindings.resolveShims` is reserved in schemaVersion 1 and will be enabled in v1.1');
    }
  }
  if (doc.decisionSlots && Object.keys(doc.decisionSlots).length > 0) {
    err('DEFERRED_FEATURE', '$.decisionSlots', '`decisionSlots` is reserved in schemaVersion 1 and will be enabled in v1.1');
  }

  // Validate entry.reply.onContinue & runtime knobs
  if (
    doc.entry.reply.onContinue !== undefined &&
    doc.entry.reply.onContinue !== 'passthrough_native' &&
    doc.entry.reply.onContinue !== 'run'
  ) {
    err('INVALID_ON_CONTINUE', '$.entry.reply.onContinue', `onContinue must be 'passthrough_native' or 'run'`);
  }
  if (doc.runtime !== undefined) {
    if (!isPlainObject(doc.runtime)) {
      err('INVALID_RUNTIME', '$.runtime', '`runtime` must be an object');
    } else {
      if (doc.runtime.barrierTimeoutMs !== undefined && (typeof doc.runtime.barrierTimeoutMs !== 'number' || doc.runtime.barrierTimeoutMs < 0)) {
        err('INVALID_RUNTIME', '$.runtime.barrierTimeoutMs', 'barrierTimeoutMs must be a non-negative number');
      }
      if (doc.runtime.defaultNodeTimeoutMs !== undefined && (typeof doc.runtime.defaultNodeTimeoutMs !== 'number' || doc.runtime.defaultNodeTimeoutMs <= 0)) {
        err('INVALID_RUNTIME', '$.runtime.defaultNodeTimeoutMs', 'defaultNodeTimeoutMs must be a positive number');
      }
      if (doc.runtime.onStop !== undefined && doc.runtime.onStop !== 'manual' && doc.runtime.onStop !== 'extract_if_min_chars') {
        err('INVALID_RUNTIME', '$.runtime.onStop', `onStop must be 'manual' or 'extract_if_min_chars'`);
      }
    }
  }

  // Validate slots
  const definedSlots = new Set<string>();
  if (doc.slots !== undefined) {
    if (!isPlainObject(doc.slots)) {
      err('INVALID_SLOTS', '$.slots', '`slots` must be an object');
    } else {
      for (const [slotId, slotDecl] of Object.entries(doc.slots)) {
        if (!isValidIdent(slotId)) {
          err('INVALID_IDENT', `$.slots.${slotId}`, `Slot name '${slotId}' must match ${IDENT_REGEX.source}`);
          continue;
        }
        if (!isPlainObject(slotDecl)) {
          err('INVALID_SLOT', `$.slots.${slotId}`, `Slot '${slotId}' declaration must be an object`);
          continue;
        }
        definedSlots.add(slotId);
        if (slotDecl.tier !== undefined && !['inherit_chat', 'fast', 'structured', 'smart'].includes(String(slotDecl.tier))) {
          err('INVALID_SLOT_TIER', `$.slots.${slotId}.tier`, `Invalid tier '${String(slotDecl.tier)}'`);
        }
      }
    }
  }

  // Pass 1: register modules, namespaces, structurally valid nodes, trackers
  const namespaceOwner = new Map<string, string>();
  const nodes = new Map<string, ResolvedNode>();
  const structurallyValidNodes = new Set<string>();
  const trackers = new Map<string, ResolvedTracker>();

  for (const [moduleId, mod] of Object.entries(doc.modules)) {
    const modPath = `$.modules.${moduleId}`;
    if (!isValidIdent(moduleId)) {
      err('INVALID_IDENT', modPath, `Module id '${moduleId}' must match ${IDENT_REGEX.source}`);
    }
    if (!isPlainObject(mod)) {
      err('INVALID_MODULE', modPath, 'Module must be an object');
      continue;
    }
    if (!isValidIdent(mod.namespace)) {
      err('INVALID_NAMESPACE', `${modPath}.namespace`, `Namespace '${String(mod.namespace)}' must match ${IDENT_REGEX.source}`);
      continue;
    }
    if (isReservedNamespace(mod.namespace)) {
      err('RESERVED_NAMESPACE', `${modPath}.namespace`, `Namespace '${mod.namespace}' is reserved (${RESERVED_NAMESPACES.join(', ')})`);
      continue;
    }
    if (mod.shim === true) {
      err('DEFERRED_FEATURE', `${modPath}.shim`, `Module '${moduleId}' sets shim: true — virtual shim resolution arrives in v1.1`);
      continue;
    }
    if (mod.imports && Object.keys(mod.imports).length > 0) {
      err('DEFERRED_FEATURE', `${modPath}.imports`, `Module '${moduleId}' declares imports — cross-module shim import contracts arrive in v1.1`);
    }
    if (namespaceOwner.has(mod.namespace)) {
      err('DUPLICATE_NAMESPACE', `${modPath}.namespace`, `Namespace '${mod.namespace}' is already provided by module '${namespaceOwner.get(mod.namespace)}'`);
      continue;
    }
    namespaceOwner.set(mod.namespace, moduleId);

    if (!isPlainObject(mod.nodes)) {
      err('MISSING_NODES', `${modPath}.nodes`, 'Module must define a `nodes` object');
      continue;
    }

    for (const [nodeId, node] of Object.entries(mod.nodes)) {
      const nPath = `${modPath}.nodes.${nodeId}`;
      if (!isValidIdent(nodeId)) {
        err('INVALID_IDENT', nPath, `Node id '${nodeId}' must match ${IDENT_REGEX.source}`);
        continue;
      }
      if (nodeId === 'reply') {
        err('RESERVED_NODE_ID', nPath, "Node id 'reply' is reserved to avoid ambiguity with 'reply.text'");
        continue;
      }
      if (!isPlainObject(node) || typeof node.kind !== 'string') {
        err('INVALID_NODE', nPath, 'Node must be an object with a `kind` field');
        continue;
      }

      const errCountBefore = diags.filter((d) => d.severity === 'error').length;
      validateNodeStructure(node as DaggerNode, nPath, definedSlots, diags);
      const { ports, primaryPort } = computeNodePorts(node as DaggerNode, nPath, diags);
      const fqn = `${mod.namespace}:${nodeId}`;
      const rn: ResolvedNode = {
        fqn,
        namespace: mod.namespace,
        moduleId,
        nodeId,
        node: node as DaggerNode,
        ports,
        primaryPort,
      };
      nodes.set(fqn, rn);

      const errCountAfter = diags.filter((d) => d.severity === 'error').length;
      if (errCountAfter === errCountBefore) {
        structurallyValidNodes.add(fqn);
        // Type-check fallback, skipValue, and text mock at load time
        validateTypedValueForNode(rn.node.fallback, rn, `${nPath}.fallback`, 'INVALID_FALLBACK', diags);
        validateTypedValueForNode(rn.node.skipValue, rn, `${nPath}.skipValue`, 'INVALID_SKIP_VALUE', diags);
        if (rn.node.kind === 'inference' && rn.node.mode === 'text' && rn.node.mock !== undefined) {
          validateTypedValueForNode(rn.node.mock, rn, `${nPath}.mock`, 'INVALID_MOCK', diags);
        }
      }
    }

    if (mod.trackers !== undefined && !isPlainObject(mod.trackers)) {
      err('INVALID_TRACKERS', `${modPath}.trackers`, 'Module `trackers` must be an object');
    } else {
      for (const [tName, tDecl] of Object.entries(mod.trackers ?? {})) {
        const tPath = `${modPath}.trackers.${tName}`;
        if (!isValidIdent(tName)) {
          err('INVALID_IDENT', tPath, `Tracker name '${tName}' must match ${IDENT_REGEX.source}`);
          continue;
        }
        if (!isPlainObject(tDecl)) {
          err('INVALID_TRACKER', tPath, 'Tracker declaration must be an object');
          continue;
        }
        if (!VALID_PORT_TYPES.has(tDecl.type) || (tDecl.type as string) === 'messages') {
          err('INVALID_TRACKER_TYPE', `${tPath}.type`, `Invalid tracker type '${String(tDecl.type)}'`);
          continue;
        }
        if (tDecl.phase !== 'pre' && tDecl.phase !== 'post') {
          err('INVALID_TRACKER_PHASE', `${tPath}.phase`, `Tracker phase must be 'pre' or 'post'`);
          continue;
        }
        if (tDecl.scope === 'character') {
          err('DEFERRED_FEATURE', `${tPath}.scope`, `Tracker scope 'character' arrives in v1.1`);
        }
        if (!matchesPortType(tDecl.initial, tDecl.type)) {
          err('INVALID_TRACKER_INITIAL', `${tPath}.initial`, `Tracker '${tName}' initial value does not match declared type '${tDecl.type}'`);
        }
        const parsedSink = parsePortRef(tDecl.sink, mod.namespace);
        if (!parsedSink.ref) {
          err('INVALID_REF', `${tPath}.sink`, parsedSink.error ?? 'Invalid tracker sink ref');
          continue;
        }
        const fqn = `${mod.namespace}:${tName}`;
        trackers.set(fqn, {
          fqn,
          namespace: mod.namespace,
          moduleId,
          name: tName,
          decl: tDecl,
          sinkRef: parsedSink.ref,
        });
      }
    }
  }

  const resolveRefType = (ref: ParsedPortRef, path: string): PortType | undefined => {
    if (ref.kind === 'reply') return 'text';
    if (ref.kind === 'lumi') {
      const t = LUMI_SOURCE_TYPES[ref.source];
      if (!t) {
        err('UNKNOWN_LUMI_SOURCE', path, `Unknown lumi source 'lumi:${ref.source}'`);
        return undefined;
      }
      return t;
    }
    if (ref.kind === 'tracker') {
      const fqn = `${ref.namespace}:${ref.name}`;
      const tr = trackers.get(fqn);
      if (!tr) {
        err('UNKNOWN_TRACKER', path, `Unknown tracker '${fqn}'`);
        return undefined;
      }
      return tr.decl.type;
    }
    const fqn = `${ref.namespace}:${ref.nodeId}`;
    const target = nodes.get(fqn);
    if (!target) {
      err('UNKNOWN_NODE', path, `Unknown node '${fqn}'`);
      return undefined;
    }
    if (ref.port !== undefined) {
      const pt = target.ports[ref.port];
      if (!pt) {
        err('UNKNOWN_PORT', path, `Node '${fqn}' has no output port '${ref.port}' (available: ${Object.keys(target.ports).join(', ') || 'none'})`);
        return undefined;
      }
      return pt;
    }
    if (!target.primaryPort) {
      err('AMBIGUOUS_PORT', path, `Node '${fqn}' has no single primary port — specify an explicit port (${Object.keys(target.ports).join(', ')})`);
      return undefined;
    }
    return target.ports[target.primaryPort];
  };

  // Pass 2: resolve dependencies & check strict types (only on structurally valid nodes!)
  const nodeDeps = new Map<string, ParsedPortRef[]>();

  for (const rn of nodes.values()) {
    if (!structurallyValidNodes.has(rn.fqn)) continue;
    const nPath = `$.modules.${rn.moduleId}.nodes.${rn.nodeId}`;
    const deps: ParsedPortRef[] = [];
    const inputTypes: Record<string, PortType> = {};

    const parseInputMap = (inputs?: Record<string, string>) => {
      if (inputs !== undefined && !isPlainObject(inputs)) {
        err('INVALID_INPUTS', `${nPath}.inputs`, '`inputs` must be an object mapping local names to PortRefs');
        return;
      }
      for (const [inName, rawRef] of Object.entries(inputs ?? {})) {
        const iPath = `${nPath}.inputs.${inName}`;
        if (!isValidIdent(inName)) {
          err('INVALID_IDENT', iPath, `Input name '${inName}' must match ${IDENT_REGEX.source}`);
          continue;
        }
        const parsed = parsePortRef(rawRef, rn.namespace);
        if (!parsed.ref) {
          err('INVALID_REF', iPath, parsed.error ?? 'Invalid port ref');
          continue;
        }
        deps.push(parsed.ref);
        const t = resolveRefType(parsed.ref, iPath);
        if (t) inputTypes[inName] = t;
      }
    };

    const checkTemplateString = (tpl: string, tPath: string) => {
      for (const key of extractTemplatePlaceholders(tpl)) {
        if (!Object.prototype.hasOwnProperty.call(inputTypes, key)) {
          err('UNDECLARED_TEMPLATE_INPUT', tPath, `Template placeholder '{{${key}}}' is not declared in node.inputs`);
          continue;
        }
        const t = inputTypes[key]!;
        if (!isScalarTemplateType(t)) {
          err('INVALID_TEMPLATE_TYPE', tPath, `Template placeholder '{{${key}}}' has non-scalar type '${t}' (only text, number, boolean can be interpolated directly)`);
        }
      }
    };

    const node = rn.node;
    switch (node.kind) {
      case 'template': {
        parseInputMap(node.inputs);
        checkTemplateString(node.template, `${nPath}.template`);
        break;
      }
      case 'macro':
        break;
      case 'messages': {
        parseInputMap(node.inputs);
        for (const [i, blk] of (node.stable_prefix ?? []).entries()) {
          checkTemplateString(blk.content, `${nPath}.stable_prefix[${i}].content`);
        }
        for (const [i, blk] of (node.volatile_suffix ?? []).entries()) {
          checkTemplateString(blk.content, `${nPath}.volatile_suffix[${i}].content`);
        }
        if (node.budgeted_history) {
          const parsed = parsePortRef(node.budgeted_history.source, rn.namespace);
          if (!parsed.ref) {
            err('INVALID_REF', `${nPath}.budgeted_history.source`, parsed.error ?? 'Invalid ref');
          } else {
            deps.push(parsed.ref);
            const t = resolveRefType(parsed.ref, `${nPath}.budgeted_history.source`);
            if (t && t !== 'messages') {
              err('TYPE_MISMATCH', `${nPath}.budgeted_history.source`, `budgeted_history.source must have type 'messages', got '${t}'`);
            }
          }
        }
        break;
      }
      case 'inference': {
        parseInputMap(node.inputs);
        if (node.messages !== undefined) {
          const parsed = parsePortRef(node.messages, rn.namespace);
          if (!parsed.ref) {
            err('INVALID_REF', `${nPath}.messages`, parsed.error ?? 'Invalid ref');
          } else {
            deps.push(parsed.ref);
            const t = resolveRefType(parsed.ref, `${nPath}.messages`);
            if (t && t !== 'messages') {
              err('TYPE_MISMATCH', `${nPath}.messages`, `inference.messages must have type 'messages', got '${t}'`);
            }
          }
        }
        if (typeof node.systemPrompt === 'string') {
          checkTemplateString(node.systemPrompt, `${nPath}.systemPrompt`);
        }
        if (typeof node.prompt === 'string') {
          checkTemplateString(node.prompt, `${nPath}.prompt`);
        }
        break;
      }
      case 'expr': {
        parseInputMap(node.inputs);
        const checkExprStr = (source: string, ePath: string) => {
          try {
            const ast = parseExpr(source);
            const { idents, unknownFunctions } = collectExprReferences(ast);
            for (const fn of unknownFunctions) {
              err('UNKNOWN_EXPR_FUNCTION', ePath, `Unknown expression function '${fn}()'`);
            }
            for (const id of idents) {
              if (!Object.prototype.hasOwnProperty.call(inputTypes, id)) {
                err('UNDECLARED_EXPR_INPUT', ePath, `Identifier '${id}' is not declared in node.inputs`);
              }
            }
          } catch (e) {
            err('INVALID_EXPR_SYNTAX', ePath, e instanceof Error ? e.message : String(e));
          }
        };
        if (typeof node.expr === 'string') checkExprStr(node.expr, `${nPath}.expr`);
        if (isPlainObject(node.outputs)) {
          for (const [k, spec] of Object.entries(node.outputs)) {
            checkExprStr(spec.expr, `${nPath}.outputs.${k}.expr`);
          }
        }
        break;
      }
      case 'map': {
        const parsed = parsePortRef(node.input, rn.namespace);
        if (!parsed.ref) {
          err('INVALID_REF', `${nPath}.input`, parsed.error ?? 'Invalid ref');
        } else {
          deps.push(parsed.ref);
          const t = resolveRefType(parsed.ref, `${nPath}.input`);
          if (t && !isScalarTemplateType(t)) {
            err('TYPE_MISMATCH', `${nPath}.input`, `map.input must be scalar (text/number/boolean), got '${t}'`);
          }
        }
        for (const [k, v] of Object.entries(node.cases)) {
          if (!matchesPortType(v, node.outputType)) {
            err('TYPE_MISMATCH', `${nPath}.cases.${k}`, `Case '${k}' value does not match outputType '${node.outputType}'`);
          }
        }
        if (!matchesPortType(node.default, node.outputType)) {
          err('TYPE_MISMATCH', `${nPath}.default`, `map.default does not match outputType '${node.outputType}'`);
        }
        break;
      }
      case 'select': {
        const parsedOn = parsePortRef(node.on, rn.namespace);
        if (!parsedOn.ref) {
          err('INVALID_REF', `${nPath}.on`, parsedOn.error ?? 'Invalid ref');
        } else {
          deps.push(parsedOn.ref);
          const t = resolveRefType(parsedOn.ref, `${nPath}.on`);
          if (t && !isScalarTemplateType(t)) {
            err('TYPE_MISMATCH', `${nPath}.on`, `select.on must be scalar (text/number/boolean), got '${t}'`);
          }
        }
        for (const [k, rawBranch] of Object.entries(node.cases)) {
          const p = parsePortRef(rawBranch, rn.namespace);
          if (!p.ref) {
            err('INVALID_REF', `${nPath}.cases.${k}`, p.error ?? 'Invalid branch ref');
          } else {
            deps.push(p.ref);
            const t = resolveRefType(p.ref, `${nPath}.cases.${k}`);
            if (t && t !== node.outputType) {
              err('TYPE_MISMATCH', `${nPath}.cases.${k}`, `select branch '${k}' has type '${t}', expected '${node.outputType}'`);
            }
          }
        }
        const parsedDef = parsePortRef(node.default, rn.namespace);
        if (!parsedDef.ref) {
          err('INVALID_REF', `${nPath}.default`, parsedDef.error ?? 'Invalid default ref');
        } else {
          deps.push(parsedDef.ref);
          const t = resolveRefType(parsedDef.ref, `${nPath}.default`);
          if (t && t !== node.outputType) {
            err('TYPE_MISMATCH', `${nPath}.default`, `select.default has type '${t}', expected '${node.outputType}'`);
          }
        }
        break;
      }
    }

    nodeDeps.set(rn.fqn, deps);
  }

  for (const tr of trackers.values()) {
    const tPath = `$.modules.${tr.moduleId}.trackers.${tr.name}.sink`;
    const sinkType = resolveRefType(tr.sinkRef, tPath);
    if (sinkType && sinkType !== tr.decl.type) {
      err('TYPE_MISMATCH', tPath, `Tracker '${tr.fqn}' sink has type '${sinkType}', expected '${tr.decl.type}'`);
    }
  }

  const replyMsgParsed = parsePortRef(doc.entry.reply.messages);
  if (!replyMsgParsed.ref) {
    err('INVALID_REF', '$.entry.reply.messages', replyMsgParsed.error ?? 'Invalid entry.reply.messages');
  } else {
    const t = resolveRefType(replyMsgParsed.ref, '$.entry.reply.messages');
    if (t && t !== 'messages') {
      err('TYPE_MISMATCH', '$.entry.reply.messages', `entry.reply.messages must resolve to 'messages', got '${t}'`);
    }
  }

  let replyParamsRef: ParsedPortRef | undefined;
  if (doc.entry.reply.parameters !== undefined) {
    const p = parsePortRef(doc.entry.reply.parameters);
    if (!p.ref) {
      err('INVALID_REF', '$.entry.reply.parameters', p.error ?? 'Invalid entry.reply.parameters');
    } else {
      replyParamsRef = p.ref;
      const t = resolveRefType(p.ref, '$.entry.reply.parameters');
      if (t && t !== 'json') {
        err('TYPE_MISMATCH', '$.entry.reply.parameters', `entry.reply.parameters must resolve to 'json', got '${t}'`);
      }
    }
  }

  let activeTrackers: string[] = [];
  if (doc.entry.trackers === undefined || doc.entry.trackers === '*') {
    activeTrackers = Array.from(trackers.keys());
  } else if (Array.isArray(doc.entry.trackers)) {
    for (const fqn of doc.entry.trackers) {
      if (!trackers.has(fqn)) {
        err('UNKNOWN_TRACKER', '$.entry.trackers', `Active tracker '${fqn}' is not declared in any module`);
      } else {
        activeTrackers.push(fqn);
      }
    }
  } else {
    err('INVALID_ENTRY_TRACKERS', '$.entry.trackers', "`entry.trackers` must be '*' or an array of tracker FQNs");
  }

  const preTrackers = activeTrackers.filter((fqn) => trackers.get(fqn)?.decl.phase === 'pre');
  const postTrackers = activeTrackers.filter((fqn) => trackers.get(fqn)?.decl.phase === 'post');

  if (diags.some((d) => d.severity === 'error') || !replyMsgParsed.ref) {
    return { ok: false, diagnostics: diags };
  }

  const replyAncestors = new Set<string>();
  const phase1Nodes = new Set<string>();
  const phase2OnlyNodes = new Set<string>();

  const walkGraph = (
    startRefs: ParsedPortRef[],
    phase: 1 | 2,
    visitedOut: Set<string>,
    recordErrors: boolean,
  ) => {
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];

    const visitRef = (ref: ParsedPortRef, fromPath: string) => {
      if (ref.kind === 'lumi') return;
      if (ref.kind === 'reply') {
        if (phase === 1 && recordErrors) {
          err('PHASE_VIOLATION', fromPath, `'reply.text' cannot be read during Phase 1 (pre-reply)`);
        }
        return;
      }
      if (ref.kind === 'tracker') {
        if (ref.stage === 'prev') return;
        const tFqn = `${ref.namespace}:${ref.name}`;
        const tr = trackers.get(tFqn)!;
        if (phase === 1 && tr.decl.phase === 'post') {
          if (recordErrors) {
            err('PHASE_VIOLATION', fromPath, `Phase 1 node cannot read Phase 2 tracker 'tracker:${tFqn}.settled'`);
          }
          return;
        }
        const key = `tracker:${tFqn}`;
        if (state.get(key) === 'visiting') {
          if (recordErrors) err('CYCLE_DETECTED', fromPath, `Cycle detected: ${[...stack, key].join(' -> ')}`);
          return;
        }
        if (state.get(key) === 'done') return;
        state.set(key, 'visiting');
        stack.push(key);
        visitRef(tr.sinkRef, `tracker:${tFqn}`);
        stack.pop();
        state.set(key, 'done');
        return;
      }

      const nFqn = `${ref.namespace}:${ref.nodeId}`;
      const key = `node:${nFqn}`;
      if (state.get(key) === 'visiting') {
        if (recordErrors) err('CYCLE_DETECTED', fromPath, `Cycle detected: ${[...stack, key].join(' -> ')}`);
        return;
      }
      if (state.get(key) === 'done') return;
      state.set(key, 'visiting');
      stack.push(key);
      visitedOut.add(nFqn);
      for (const dep of nodeDeps.get(nFqn) ?? []) {
        visitRef(dep, nFqn);
      }
      stack.pop();
      state.set(key, 'done');
    };

    for (const r of startRefs) {
      visitRef(r, phase === 1 ? '$.entry.reply' : '$.entry.trackers(post)');
    }
  };

  const replyOnlyRoots: ParsedPortRef[] = [
    replyMsgParsed.ref,
    ...(replyParamsRef ? [replyParamsRef] : []),
  ];
  walkGraph(replyOnlyRoots, 1, replyAncestors, false);

  const phase1Roots: ParsedPortRef[] = [
    ...replyOnlyRoots,
    ...preTrackers.map((fqn) => trackers.get(fqn)!.sinkRef),
  ];
  walkGraph(phase1Roots, 1, phase1Nodes, true);

  const phase2All = new Set<string>();
  const phase2Roots: ParsedPortRef[] = postTrackers.map((fqn) => trackers.get(fqn)!.sinkRef);
  walkGraph(phase2Roots, 2, phase2All, true);
  for (const n of phase2All) {
    if (!phase1Nodes.has(n)) phase2OnlyNodes.add(n);
  }

  // Warn on unreachable nodes
  for (const rn of nodes.values()) {
    if (!phase1Nodes.has(rn.fqn) && !phase2OnlyNodes.has(rn.fqn)) {
      warn(
        'UNREACHABLE_NODE',
        `$.modules.${rn.moduleId}.nodes.${rn.nodeId}`,
        `Node '${rn.fqn}' is not reachable from entry.reply or active trackers and will never execute`,
      );
    }
  }

  // Cache-stability lint
  const cacheWarnings: string[] = [];
  const isDynamicMemo = new Map<string, boolean>();
  const isRefDynamic = (ref: ParsedPortRef, seen = new Set<string>()): boolean => {
    if (ref.kind === 'reply' || ref.kind === 'tracker') return true;
    if (ref.kind === 'lumi') return DYNAMIC_LUMI_SOURCES.has(ref.source);
    const fqn = `${ref.namespace}:${ref.nodeId}`;
    if (isDynamicMemo.has(fqn)) return isDynamicMemo.get(fqn)!;
    if (seen.has(fqn)) return false;
    seen.add(fqn);
    const rn = nodes.get(fqn);
    if (!rn) return false;
    let dyn = false;
    if (rn.node.kind === 'inference' || rn.node.kind === 'macro' || rn.node.triggerChance !== undefined) {
      dyn = true;
    } else {
      for (const d of nodeDeps.get(fqn) ?? []) {
        if (isRefDynamic(d, seen)) {
          dyn = true;
          break;
        }
      }
    }
    isDynamicMemo.set(fqn, dyn);
    return dyn;
  };

  for (const fqn of phase1Nodes) {
    const rn = nodes.get(fqn)!;
    if (rn.node.kind !== 'messages' || rn.node.allowDynamicPrefix) continue;
    const msgNode = rn.node as MessagesNode;
    const prefixPlaceholders = new Set<string>();
    for (const blk of msgNode.stable_prefix ?? []) {
      for (const key of extractTemplatePlaceholders(blk.content)) {
        prefixPlaceholders.add(key);
      }
    }
    for (const key of prefixPlaceholders) {
      const rawRef = msgNode.inputs?.[key];
      if (!rawRef) continue;
      const parsed = parsePortRef(rawRef, rn.namespace).ref;
      if (parsed && isRefDynamic(parsed)) {
        const msg = `Cache-stability warning: dynamic input '${key}' (${rawRef}) feeds into '${fqn}.stable_prefix', which may bust KV/prompt caches every turn. Move it to volatile_suffix or set allowDynamicPrefix: true.`;
        cacheWarnings.push(msg);
        warn('CACHE_DYNAMIC_PREFIX', `$.modules.${rn.moduleId}.nodes.${rn.nodeId}.stable_prefix`, msg);
      }
    }
  }

  const ok = !diags.some((d) => d.severity === 'error');
  return {
    ok,
    diagnostics: diags,
    plan: ok
      ? {
          document: doc,
          nodes,
          trackers,
          activeTrackers,
          preTrackers,
          postTrackers,
          replyMessagesRef: replyMsgParsed.ref,
          replyParametersRef: replyParamsRef,
          nodeDeps,
          replyAncestors,
          phase1Nodes,
          phase2OnlyNodes,
          cacheWarnings,
        }
      : undefined,
  };
}

function validateNodeStructure(
  node: DaggerNode,
  path: string,
  definedSlots: Set<string>,
  diags: Diagnostic[],
): void {
  const err = (code: string, p: string, message: string) =>
    diags.push({ severity: 'error', code, path: p, message });

  if (node.cache !== undefined && node.cache !== 'turn' && node.cache !== 'none') {
    err('INVALID_CACHE_POLICY', `${path}.cache`, `cache must be 'turn' or 'none'`);
  }
  if (node.triggerChance !== undefined) {
    if (typeof node.triggerChance !== 'number' || !Number.isFinite(node.triggerChance) || node.triggerChance < 0 || node.triggerChance > 1) {
      err('INVALID_TRIGGER_CHANCE', `${path}.triggerChance`, `triggerChance must be a number in [0, 1]`);
    }
  }
  if (node.onError !== undefined && !['fail', 'default', 'mock'].includes(node.onError)) {
    err('INVALID_ON_ERROR', `${path}.onError`, `onError must be 'fail', 'default', or 'mock'`);
  }

  switch (node.kind) {
    case 'template': {
      const n = node as TemplateNode;
      if (typeof n.template !== 'string') {
        err('MISSING_TEMPLATE', `${path}.template`, `template node requires a string 'template' field`);
      }
      break;
    }
    case 'macro': {
      if (typeof node.template !== 'string') {
        err('MISSING_TEMPLATE', `${path}.template`, `macro node requires a string 'template' field`);
      }
      break;
    }
    case 'messages': {
      const n = node as MessagesNode;
      for (const field of ['stable_prefix', 'volatile_suffix'] as const) {
        const arr = n[field];
        if (arr === undefined) continue;
        if (!Array.isArray(arr)) {
          err('INVALID_MESSAGES_FIELD', `${path}.${field}`, `${field} must be an array of { role, content }`);
          continue;
        }
        arr.forEach((b, idx) => {
          if (
            !isPlainObject(b) ||
            !['system', 'user', 'assistant'].includes(String(b.role)) ||
            typeof b.content !== 'string'
          ) {
            err('INVALID_MESSAGE_BLOCK', `${path}.${field}[${idx}]`, `Message block must have role ('system'|'user'|'assistant') and string content`);
          }
        });
      }
      if (n.budgeted_history !== undefined) {
        if (!isPlainObject(n.budgeted_history) || typeof n.budgeted_history.source !== 'string') {
          err('INVALID_HISTORY_BUDGET', `${path}.budgeted_history`, `budgeted_history must be an object with a string 'source'`);
        }
      }
      break;
    }
    case 'inference': {
      const n = node as InferenceNode;
      if (n.mode === 'decision') {
        err('DEFERRED_FEATURE', `${path}.mode`, `inference mode 'decision' arrives in v1.1`);
        break;
      }
      if (n.mode !== 'text' && n.mode !== 'structured') {
        err('INVALID_INFERENCE_MODE', `${path}.mode`, `inference mode must be 'text' or 'structured'`);
      }
      if (!isValidIdent(n.slot)) {
        err('INVALID_SLOT', `${path}.slot`, `inference.slot must be a valid identifier`);
      } else if (!definedSlots.has(n.slot) && n.slot !== 'inherit_chat') {
        err('UNKNOWN_SLOT', `${path}.slot`, `Slot '${n.slot}' is not declared in $.slots (or use 'inherit_chat')`);
      }
      const hasPrompt = typeof n.prompt === 'string';
      const hasMessages = typeof n.messages === 'string';
      if (hasPrompt === hasMessages) {
        err('INVALID_INFERENCE_INPUT', path, `inference node must specify exactly one of 'prompt' or 'messages'`);
      }
      if (hasMessages && n.systemPrompt !== undefined) {
        err('CONFLICTING_SYSTEM_PROMPT', `${path}.systemPrompt`, `systemPrompt cannot be set when 'messages' is used`);
      }
      if (n.reasoning !== undefined) {
        const valid =
          n.reasoning === 'off' ||
          n.reasoning === 'inherit' ||
          (isPlainObject(n.reasoning) && n.reasoning.source === 'custom');
        if (!valid) {
          err('INVALID_REASONING', `${path}.reasoning`, `reasoning must be 'off', 'inherit', or { source: 'custom', effort?, maxTokens? }`);
        }
      }
      if (n.mode === 'structured') {
        if (!isPlainObject(n.schema) || n.schema.type !== 'object' || !isPlainObject(n.schema.properties)) {
          err('MISSING_SCHEMA', `${path}.schema`, `structured inference node requires schema: { type: 'object', properties: {...} }`);
        } else {
          const schemaShapeErrors = validateJsonSchemaDefinition(n.schema, `${path}.schema`);
          for (const se of schemaShapeErrors) {
            err('INVALID_SCHEMA', `${path}.schema`, se);
          }
          if (schemaShapeErrors.length === 0 && n.mock !== undefined) {
            const mockErrors = validateAgainstJsonSchema(n.mock, n.schema);
            if (mockErrors.length > 0) {
              err('INVALID_MOCK', `${path}.mock`, `mock does not match schema: ${mockErrors.join('; ')}`);
            }
          }
        }
      }
      break;
    }
    case 'expr': {
      const n = node as ExprNode;
      const hasSingle = typeof n.expr === 'string';
      const hasMulti = isPlainObject(n.outputs) && Object.keys(n.outputs).length > 0;
      if (hasSingle === hasMulti) {
        err('INVALID_EXPR_NODE', path, `expr node must specify either 'expr' (+ 'outputType') or 'outputs'`);
      }
      if (hasSingle && (!n.outputType || !VALID_PORT_TYPES.has(n.outputType))) {
        err('INVALID_OUTPUT_TYPE', `${path}.outputType`, `expr node requires a valid outputType`);
      }
      if (hasMulti) {
        for (const [k, spec] of Object.entries(n.outputs!)) {
          if (!isValidIdent(k)) err('INVALID_IDENT', `${path}.outputs.${k}`, `Invalid output port name '${k}'`);
          if (!isPlainObject(spec) || !VALID_PORT_TYPES.has(spec.type as PortType) || typeof spec.expr !== 'string') {
            err('INVALID_EXPR_OUTPUT', `${path}.outputs.${k}`, `Each expr output must specify { type, expr }`);
          }
        }
      }
      break;
    }
    case 'map': {
      const n = node as MapNode;
      if (!VALID_PORT_TYPES.has(n.outputType)) {
        err('INVALID_OUTPUT_TYPE', `${path}.outputType`, `Invalid map outputType '${String(n.outputType)}'`);
      }
      if (typeof n.input !== 'string') {
        err('MISSING_INPUT', `${path}.input`, `map node requires 'input' PortRef`);
      }
      if (!isPlainObject(n.cases)) {
        err('MISSING_CASES', `${path}.cases`, `map node requires a 'cases' object`);
      }
      if (n.default === undefined) {
        err('MISSING_DEFAULT', `${path}.default`, `map node requires a 'default' value`);
      }
      break;
    }
    case 'select': {
      const n = node as SelectNode;
      if (!VALID_PORT_TYPES.has(n.outputType)) {
        err('INVALID_OUTPUT_TYPE', `${path}.outputType`, `Invalid select outputType '${String(n.outputType)}'`);
      }
      if (typeof n.on !== 'string') {
        err('MISSING_ON', `${path}.on`, `select node requires 'on' PortRef`);
      }
      if (!isPlainObject(n.cases)) {
        err('MISSING_CASES', `${path}.cases`, `select node requires a 'cases' object`);
      }
      if (typeof n.default !== 'string') {
        err('MISSING_DEFAULT', `${path}.default`, `select node requires a 'default' PortRef`);
      }
      break;
    }
    default:
      err('UNKNOWN_NODE_KIND', `${path}.kind`, `Unknown node kind '${String((node as { kind?: unknown }).kind)}'`);
  }
}
