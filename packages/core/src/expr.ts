import { canonicalJson, seededRandom } from './hash';
import { isPlainObject } from './json-schema';

const MAX_AST_DEPTH = 32;
const MAX_TOKENS = 512;
const MAX_EVAL_STEPS = 1000;

type TokenType =
  | 'number'
  | 'string'
  | 'ident'
  | 'op'
  | 'punct'
  | 'eof';

interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

const TWO_CHAR_OPS = new Set(['??', '||', '&&', '==', '!=', '<=', '>=']);
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '%', '<', '>', '!', '?']);
const PUNCT = new Set(['(', ')', '[', ']', '{', '}', ',', '.', ':']);

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }

    // Number literal
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < input.length && input[i + 1]! >= '0' && input[i + 1]! <= '9')) {
      const start = i;
      let sawDot = false;
      while (i < input.length) {
        const c = input[i]!;
        if (c >= '0' && c <= '9') {
          i++;
        } else if (c === '.' && !sawDot) {
          sawDot = true;
          i++;
        } else {
          break;
        }
      }
      tokens.push({ type: 'number', value: input.slice(start, i), pos: start });
      continue;
    }

    // String literal ('...' or "...")
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i++;
      let str = '';
      let closed = false;
      while (i < input.length) {
        const c = input[i++]!;
        if (c === '\\') {
          if (i >= input.length) throw new Error(`Unterminated escape in string at ${start}`);
          const next = input[i++]!;
          if (next === 'n') str += '\n';
          else if (next === 'r') str += '\r';
          else if (next === 't') str += '\t';
          else if (next === '\\') str += '\\';
          else if (next === quote) str += quote;
          else str += next;
        } else if (c === quote) {
          closed = true;
          break;
        } else {
          str += c;
        }
      }
      if (!closed) throw new Error(`Unterminated string literal at ${start}`);
      tokens.push({ type: 'string', value: str, pos: start });
      continue;
    }

    // Identifier / keyword
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      const start = i++;
      while (i < input.length) {
        const c = input[i]!;
        if (
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_'
        ) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ type: 'ident', value: input.slice(start, i), pos: start });
      continue;
    }

    // Two-char operator
    const two = input.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ type: 'op', value: two, pos: i });
      i += 2;
      continue;
    }

    if (ONE_CHAR_OPS.has(ch)) {
      tokens.push({ type: 'op', value: ch, pos: i });
      i++;
      continue;
    }

    if (PUNCT.has(ch)) {
      tokens.push({ type: 'punct', value: ch, pos: i });
      i++;
      continue;
    }

    throw new Error(`Unexpected character '${ch}' at position ${i}`);
  }
  tokens.push({ type: 'eof', value: '', pos: input.length });
  if (tokens.length > MAX_TOKENS) {
    throw new Error(`Expression exceeds maximum token limit (${MAX_TOKENS})`);
  }
  return tokens;
}

export type ExprAst =
  | { type: 'literal'; value: string | number | boolean | null }
  | { type: 'ident'; name: string }
  | { type: 'array'; elements: ExprAst[] }
  | { type: 'object'; entries: Array<{ key: string; value: ExprAst }> }
  | { type: 'unary'; op: '!' | '-'; arg: ExprAst }
  | { type: 'binary'; op: string; left: ExprAst; right: ExprAst }
  | { type: 'ternary'; test: ExprAst; consequent: ExprAst; alternate: ExprAst }
  | { type: 'member'; object: ExprAst; property: string }
  | { type: 'index'; object: ExprAst; index: ExprAst }
  | { type: 'call'; callee: string; args: ExprAst[] };

class ExprParser {
  private pos = 0;
  private depth = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos]!;
  }

  private next(): Token {
    return this.tokens[this.pos++]!;
  }

  private match(type: TokenType, value?: string): boolean {
    const t = this.peek();
    if (t.type !== type) return false;
    if (value !== undefined && t.value !== value) return false;
    this.pos++;
    return true;
  }

  private expect(type: TokenType, value?: string): Token {
    const t = this.peek();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new Error(`Expected ${value ?? type}, got '${t.value || t.type}' at position ${t.pos}`);
    }
    return this.next();
  }

  private withDepth<T>(fn: () => T): T {
    this.depth++;
    if (this.depth > MAX_AST_DEPTH) {
      throw new Error(`Expression exceeds maximum nesting depth (${MAX_AST_DEPTH})`);
    }
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  parse(): ExprAst {
    const ast = this.parseTernary();
    if (this.peek().type !== 'eof') {
      throw new Error(`Unexpected token '${this.peek().value}' at position ${this.peek().pos}`);
    }
    const depth = measureAstDepth(ast);
    if (depth > MAX_AST_DEPTH) {
      throw new Error(`Expression exceeds maximum AST depth (${MAX_AST_DEPTH})`);
    }
    return ast;
  }

  private parseTernary(): ExprAst {
    const test = this.parseNullish();
    if (this.match('op', '?')) {
      return this.withDepth(() => {
        const consequent = this.parseTernary();
        this.expect('punct', ':');
        const alternate = this.parseTernary();
        return { type: 'ternary', test, consequent, alternate };
      });
    }
    return test;
  }

  private parseNullish(): ExprAst {
    let left = this.parseOr();
    while (this.match('op', '??')) {
      left = { type: 'binary', op: '??', left, right: this.parseOr() };
    }
    return left;
  }

  private parseOr(): ExprAst {
    let left = this.parseAnd();
    while (this.match('op', '||')) {
      left = { type: 'binary', op: '||', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): ExprAst {
    let left = this.parseEquality();
    while (this.match('op', '&&')) {
      left = { type: 'binary', op: '&&', left, right: this.parseEquality() };
    }
    return left;
  }

  private parseEquality(): ExprAst {
    let left = this.parseComparison();
    while (true) {
      if (this.match('op', '==')) {
        left = { type: 'binary', op: '==', left, right: this.parseComparison() };
      } else if (this.match('op', '!=')) {
        left = { type: 'binary', op: '!=', left, right: this.parseComparison() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseComparison(): ExprAst {
    let left = this.parseAdditive();
    while (true) {
      const t = this.peek();
      if (t.type === 'op' && (t.value === '<' || t.value === '<=' || t.value === '>' || t.value === '>=')) {
        this.next();
        left = { type: 'binary', op: t.value, left, right: this.parseAdditive() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseAdditive(): ExprAst {
    let left = this.parseMultiplicative();
    while (true) {
      const t = this.peek();
      if (t.type === 'op' && (t.value === '+' || t.value === '-')) {
        this.next();
        left = { type: 'binary', op: t.value, left, right: this.parseMultiplicative() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): ExprAst {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (t.type === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        this.next();
        left = { type: 'binary', op: t.value, left, right: this.parseUnary() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): ExprAst {
    if (this.match('op', '!')) {
      return this.withDepth(() => ({ type: 'unary', op: '!', arg: this.parseUnary() }));
    }
    if (this.match('op', '-')) {
      return this.withDepth(() => ({ type: 'unary', op: '-', arg: this.parseUnary() }));
    }
    return this.parsePostfix();
  }

  private parsePostfix(): ExprAst {
    let expr = this.parsePrimary();
    while (true) {
      if (this.match('punct', '.')) {
        const prop = this.expect('ident');
        expr = { type: 'member', object: expr, property: prop.value };
      } else if (this.match('punct', '[')) {
        const idx = this.parseTernary();
        this.expect('punct', ']');
        expr = { type: 'index', object: expr, index: idx };
      } else {
        break;
      }
    }
    return expr;
  }

  private parsePrimary(): ExprAst {
    const t = this.peek();
    if (t.type === 'number') {
      this.next();
      const num = Number(t.value);
      if (!Number.isFinite(num)) throw new Error(`Invalid number literal '${t.value}'`);
      return { type: 'literal', value: num };
    }
    if (t.type === 'string') {
      this.next();
      return { type: 'literal', value: t.value };
    }
    if (t.type === 'ident') {
      this.next();
      if (t.value === 'true') return { type: 'literal', value: true };
      if (t.value === 'false') return { type: 'literal', value: false };
      if (t.value === 'null') return { type: 'literal', value: null };
      if (this.match('punct', '(')) {
        return this.withDepth(() => {
          const args: ExprAst[] = [];
          if (!this.match('punct', ')')) {
            do {
              args.push(this.parseTernary());
            } while (this.match('punct', ','));
            this.expect('punct', ')');
          }
          return { type: 'call', callee: t.value, args };
        });
      }
      return { type: 'ident', name: t.value };
    }
    if (this.match('punct', '(')) {
      return this.withDepth(() => {
        const inner = this.parseTernary();
        this.expect('punct', ')');
        return inner;
      });
    }
    if (this.match('punct', '[')) {
      const elements: ExprAst[] = [];
      if (!this.match('punct', ']')) {
        do {
          elements.push(this.parseTernary());
        } while (this.match('punct', ','));
        this.expect('punct', ']');
      }
      return { type: 'array', elements };
    }
    if (this.match('punct', '{')) {
      const entries: Array<{ key: string; value: ExprAst }> = [];
      if (!this.match('punct', '}')) {
        do {
          const keyTok = this.peek();
          let key: string;
          if (keyTok.type === 'ident' || keyTok.type === 'string') {
            key = this.next().value;
          } else {
            throw new Error(`Expected object key at position ${keyTok.pos}`);
          }
          this.expect('punct', ':');
          const value = this.parseTernary();
          entries.push({ key, value });
        } while (this.match('punct', ','));
        this.expect('punct', '}');
      }
      return { type: 'object', entries };
    }
    throw new Error(`Unexpected token '${t.value || t.type}' at position ${t.pos}`);
  }
}

export const BUILTIN_EXPR_FUNCTIONS = new Set([
  'clamp',
  'min',
  'max',
  'round',
  'floor',
  'ceil',
  'abs',
  'contains',
  'append',
  'remove',
  'unique',
  'len',
  'join',
  'compact',
  'slice',
  'keys',
  'merge',
  'str',
  'trim',
  'lower',
  'upper',
  'empty',
  'replace',
  'rand',
  'chance',
]);

/** Iterative AST depth measurement (immune to call-stack overflow). */
function measureAstDepth(root: ExprAst): number {
  let maxDepth = 0;
  const stack: Array<{ node: ExprAst; depth: number }> = [{ node: root, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) maxDepth = depth;
    switch (node.type) {
      case 'array':
        for (const e of node.elements) stack.push({ node: e, depth: depth + 1 });
        break;
      case 'object':
        for (const e of node.entries) stack.push({ node: e.value, depth: depth + 1 });
        break;
      case 'unary':
        stack.push({ node: node.arg, depth: depth + 1 });
        break;
      case 'binary':
        stack.push({ node: node.left, depth: depth + 1 });
        stack.push({ node: node.right, depth: depth + 1 });
        break;
      case 'ternary':
        stack.push({ node: node.test, depth: depth + 1 });
        stack.push({ node: node.consequent, depth: depth + 1 });
        stack.push({ node: node.alternate, depth: depth + 1 });
        break;
      case 'member':
        stack.push({ node: node.object, depth: depth + 1 });
        break;
      case 'index':
        stack.push({ node: node.object, depth: depth + 1 });
        stack.push({ node: node.index, depth: depth + 1 });
        break;
      case 'call':
        for (const a of node.args) stack.push({ node: a, depth: depth + 1 });
        break;
    }
  }
  return maxDepth;
}

export function parseExpr(source: string): ExprAst {
  const tokens = tokenize(source);
  return new ExprParser(tokens).parse();
}

export function collectExprReferences(ast: ExprAst): { idents: Set<string>; unknownFunctions: Set<string> } {
  const idents = new Set<string>();
  const unknownFunctions = new Set<string>();
  const walk = (node: ExprAst) => {
    switch (node.type) {
      case 'literal':
        return;
      case 'ident':
        idents.add(node.name);
        return;
      case 'array':
        node.elements.forEach(walk);
        return;
      case 'object':
        node.entries.forEach((e) => walk(e.value));
        return;
      case 'unary':
        walk(node.arg);
        return;
      case 'binary':
        walk(node.left);
        walk(node.right);
        return;
      case 'ternary':
        walk(node.test);
        walk(node.consequent);
        walk(node.alternate);
        return;
      case 'member':
        walk(node.object);
        return;
      case 'index':
        walk(node.object);
        walk(node.index);
        return;
      case 'call':
        if (!BUILTIN_EXPR_FUNCTIONS.has(node.callee)) {
          unknownFunctions.add(node.callee);
        }
        node.args.forEach(walk);
        return;
    }
  };
  walk(ast);
  return { idents, unknownFunctions };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a === 'object') {
    return canonicalJson(a) === canonicalJson(b);
  }
  return false;
}

function assertFiniteNumber(v: unknown, ctx: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`${ctx}: expected finite number, got ${typeof v}`);
  }
  return v;
}

function isEmptyValue(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return true;
  if (typeof v === 'number' || typeof v === 'boolean') return false;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

export interface ExprEvalContext {
  env: Record<string, unknown>;
  /** Deterministic RNG seed for `rand(salt)` / `chance(p, salt)` */
  rngSeed?: string;
}

export function evalExprAst(ast: ExprAst, ctx: ExprEvalContext): unknown {
  let steps = 0;

  const evalNode = (node: ExprAst): unknown => {
    steps++;
    if (steps > MAX_EVAL_STEPS) {
      throw new Error(`Expression exceeded maximum evaluation steps (${MAX_EVAL_STEPS})`);
    }
    switch (node.type) {
      case 'literal':
        return node.value;
      case 'ident':
        return Object.prototype.hasOwnProperty.call(ctx.env, node.name)
          ? ctx.env[node.name]
          : undefined;
      case 'array':
        return node.elements.map(evalNode);
      case 'object': {
        const out: Record<string, unknown> = {};
        for (const e of node.entries) {
          if (e.key === '__proto__' || e.key === 'constructor' || e.key === 'prototype') {
            throw new Error(`Forbidden object key '${e.key}'`);
          }
          out[e.key] = evalNode(e.value);
        }
        return out;
      }
      case 'unary': {
        const val = evalNode(node.arg);
        if (node.op === '!') return !val;
        const n = assertFiniteNumber(val, 'unary -');
        return -n;
      }
      case 'ternary': {
        const test = evalNode(node.test);
        return test ? evalNode(node.consequent) : evalNode(node.alternate);
      }
      case 'member': {
        if (
          node.property === '__proto__' ||
          node.property === 'constructor' ||
          node.property === 'prototype'
        ) {
          return undefined;
        }
        const obj = evalNode(node.object);
        if (isPlainObject(obj) && Object.prototype.hasOwnProperty.call(obj, node.property)) {
          return obj[node.property];
        }
        return undefined;
      }
      case 'index': {
        const target = evalNode(node.object);
        const key = evalNode(node.index);
        if (Array.isArray(target)) {
          if (typeof key !== 'number' || !Number.isInteger(key)) return undefined;
          return key >= 0 && key < target.length ? target[key] : undefined;
        }
        if (isPlainObject(target) && typeof key === 'string') {
          if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
          return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : undefined;
        }
        return undefined;
      }
      case 'binary': {
        if (node.op === '&&') {
          const l = evalNode(node.left);
          return l ? evalNode(node.right) : l;
        }
        if (node.op === '||') {
          const l = evalNode(node.left);
          return l ? l : evalNode(node.right);
        }
        if (node.op === '??') {
          const l = evalNode(node.left);
          return l !== null && l !== undefined ? l : evalNode(node.right);
        }
        const left = evalNode(node.left);
        const right = evalNode(node.right);
        switch (node.op) {
          case '==':
            return deepEqual(left, right);
          case '!=':
            return !deepEqual(left, right);
          case '<':
            return assertFiniteNumber(left, '<') < assertFiniteNumber(right, '<');
          case '<=':
            return assertFiniteNumber(left, '<=') <= assertFiniteNumber(right, '<=');
          case '>':
            return assertFiniteNumber(left, '>') > assertFiniteNumber(right, '>');
          case '>=':
            return assertFiniteNumber(left, '>=') >= assertFiniteNumber(right, '>=');
          case '+':
            if (typeof left === 'string' && typeof right === 'string') return left + right;
            return assertFiniteNumber(
              assertFiniteNumber(left, '+') + assertFiniteNumber(right, '+'),
              '+',
            );
          case '-':
            return assertFiniteNumber(
              assertFiniteNumber(left, '-') - assertFiniteNumber(right, '-'),
              '-',
            );
          case '*':
            return assertFiniteNumber(
              assertFiniteNumber(left, '*') * assertFiniteNumber(right, '*'),
              '*',
            );
          case '/': {
            const a = assertFiniteNumber(left, '/');
            const b = assertFiniteNumber(right, '/');
            if (b === 0) throw new Error('Division by zero');
            return assertFiniteNumber(a / b, '/');
          }
          case '%': {
            const a = assertFiniteNumber(left, '%');
            const b = assertFiniteNumber(right, '%');
            if (b === 0) throw new Error('Modulo by zero');
            return assertFiniteNumber(a % b, '%');
          }
          default:
            throw new Error(`Unsupported binary operator '${node.op}'`);
        }
      }
      case 'call': {
        const args = node.args.map(evalNode);
        return callBuiltin(node.callee, args, ctx.rngSeed ?? 'default');
      }
    }
  };

  return evalNode(ast);
}

function callBuiltin(name: string, args: unknown[], rngSeed: string): unknown {
  switch (name) {
    case 'clamp': {
      const x = assertFiniteNumber(args[0], 'clamp');
      const lo = assertFiniteNumber(args[1], 'clamp');
      const hi = assertFiniteNumber(args[2], 'clamp');
      return Math.min(hi, Math.max(lo, x));
    }
    case 'min': {
      if (args.length === 0) throw new Error('min() requires at least 1 argument');
      return Math.min(...args.map((a) => assertFiniteNumber(a, 'min')));
    }
    case 'max': {
      if (args.length === 0) throw new Error('max() requires at least 1 argument');
      return Math.max(...args.map((a) => assertFiniteNumber(a, 'max')));
    }
    case 'round':
      return Math.round(assertFiniteNumber(args[0], 'round'));
    case 'floor':
      return Math.floor(assertFiniteNumber(args[0], 'floor'));
    case 'ceil':
      return Math.ceil(assertFiniteNumber(args[0], 'ceil'));
    case 'abs':
      return Math.abs(assertFiniteNumber(args[0], 'abs'));
    case 'contains': {
      const list = args[0];
      if (typeof list === 'string') return typeof args[1] === 'string' && list.includes(args[1]);
      if (!Array.isArray(list)) throw new Error('contains() expects a list or string');
      return list.some((item) => deepEqual(item, args[1]));
    }
    case 'append': {
      const list = args[0];
      if (!Array.isArray(list)) throw new Error('append() expects a list');
      return [...list, args[1]];
    }
    case 'remove': {
      const list = args[0];
      if (!Array.isArray(list)) throw new Error('remove() expects a list');
      return list.filter((item) => !deepEqual(item, args[1]));
    }
    case 'unique': {
      const list = args[0];
      if (!Array.isArray(list)) throw new Error('unique() expects a list');
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const item of list) {
        const key = canonicalJson(item);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(item);
        }
      }
      return out;
    }
    case 'len': {
      const v = args[0];
      if (typeof v === 'string' || Array.isArray(v)) return v.length;
      if (isPlainObject(v)) return Object.keys(v).length;
      return 0;
    }
    case 'join': {
      const list = args[0];
      const sep = args[1] === undefined ? ', ' : String(args[1]);
      if (!Array.isArray(list)) throw new Error('join() expects a list');
      return list.map((x) => (x === null || x === undefined ? '' : String(x))).join(sep);
    }
    case 'compact': {
      const list = args[0];
      if (!Array.isArray(list)) throw new Error('compact() expects a list');
      return list.filter((x) => !isEmptyValue(x));
    }
    case 'slice': {
      const target = args[0];
      const start = assertFiniteNumber(args[1], 'slice');
      const end = args[2] === undefined ? undefined : assertFiniteNumber(args[2], 'slice');
      if (typeof target === 'string' || Array.isArray(target)) {
        return target.slice(start, end);
      }
      throw new Error('slice() expects a list or string');
    }
    case 'keys': {
      const obj = args[0];
      if (!isPlainObject(obj)) throw new Error('keys() expects an object');
      return Object.keys(obj);
    }
    case 'merge': {
      const a = args[0];
      const b = args[1];
      if (!isPlainObject(a) || !isPlainObject(b)) {
        throw new Error('merge() expects two objects');
      }
      return { ...a, ...b };
    }
    case 'str': {
      const v = args[0];
      if (v === null || v === undefined) return '';
      if (typeof v === 'string') return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      return JSON.stringify(v);
    }
    case 'trim':
      return typeof args[0] === 'string' ? args[0].trim() : '';
    case 'lower':
      return typeof args[0] === 'string' ? args[0].toLowerCase() : '';
    case 'upper':
      return typeof args[0] === 'string' ? args[0].toUpperCase() : '';
    case 'empty':
      return isEmptyValue(args[0]);
    case 'replace': {
      const s = typeof args[0] === 'string' ? args[0] : '';
      const from = typeof args[1] === 'string' ? args[1] : '';
      const to = typeof args[2] === 'string' ? args[2] : '';
      return from === '' ? s : s.split(from).join(to);
    }
    case 'rand': {
      const salt = args[0] === undefined ? '' : String(args[0]);
      return seededRandom(`${rngSeed}:${salt}`);
    }
    case 'chance': {
      const p = assertFiniteNumber(args[0], 'chance');
      const salt = args[1] === undefined ? '' : String(args[1]);
      if (p <= 0) return false;
      if (p >= 1) return true;
      return seededRandom(`${rngSeed}:${salt}`) < p;
    }
    default:
      throw new Error(`Unknown expression function '${name}'`);
  }
}

export function evaluateExpr(source: string, ctx: ExprEvalContext): unknown {
  return evalExprAst(parseExpr(source), ctx);
}
