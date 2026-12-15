import { parseExpressionAt, type AnyNode } from 'acorn';

const BLOCKED_PROPS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_STEPS = 5000;

const SAFE_GLOBALS: Record<string, unknown> = Object.freeze({
  Object,
  Array,
  String,
  Number,
  Boolean,
  Math,
  JSON,
  undefined,
  NaN,
  Infinity,
});

function evalAst(node: any, env: Record<string, unknown>, budget: { steps: number }): any {
  if (++budget.steps > MAX_STEPS) {
    throw new Error('JS expression exceeded step budget');
  }
  switch (node.type) {
    case 'Literal':
      return node.value;
    case 'Identifier':
      if (node.name in env) return env[node.name];
      if (node.name in SAFE_GLOBALS) return SAFE_GLOBALS[node.name];
      return undefined;
    case 'TemplateLiteral': {
      let out = '';
      for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i].value.cooked ?? node.quasis[i].value.raw;
        if (i < node.expressions.length) {
          const val = evalAst(node.expressions[i], env, budget);
          out += val === undefined || val === null ? '' : String(val);
        }
      }
      return out;
    }
    case 'ArrayExpression':
      return node.elements.flatMap((el: any) => {
        if (!el) return [undefined];
        if (el.type === 'SpreadElement') return [...evalAst(el.argument, env, budget)];
        return [evalAst(el, env, budget)];
      });
    case 'ObjectExpression': {
      const obj: Record<string, unknown> = {};
      for (const prop of node.properties) {
        if (prop.type === 'SpreadElement') {
          Object.assign(obj, evalAst(prop.argument, env, budget));
          continue;
        }
        const key = prop.computed
          ? String(evalAst(prop.key, env, budget))
          : prop.key.type === 'Identifier'
            ? prop.key.name
            : String(prop.key.value);
        if (BLOCKED_PROPS.has(key)) throw new Error(`Blocked property '${key}'`);
        obj[key] = evalAst(prop.value, env, budget);
      }
      return obj;
    }
    case 'UnaryExpression': {
      const arg = evalAst(node.argument, env, budget);
      switch (node.operator) {
        case '!': return !arg;
        case '-': return -arg;
        case '+': return +arg;
        case 'typeof': return typeof arg;
        default: throw new Error(`Unsupported unary operator '${node.operator}'`);
      }
    }
    case 'BinaryExpression': {
      const l = evalAst(node.left, env, budget);
      const r = evalAst(node.right, env, budget);
      switch (node.operator) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return l / r;
        case '%': return l % r;
        case '**': return l ** r;
        case '==': return l == r;
        case '!=': return l != r;
        case '===': return l === r;
        case '!==': return l !== r;
        case '<': return l < r;
        case '<=': return l <= r;
        case '>': return l > r;
        case '>=': return l >= r;
        case 'in': return l in r;
        default: throw new Error(`Unsupported binary operator '${node.operator}'`);
      }
    }
    case 'LogicalExpression': {
      const l = evalAst(node.left, env, budget);
      if (node.operator === '&&') return l ? evalAst(node.right, env, budget) : l;
      if (node.operator === '||') return l ? l : evalAst(node.right, env, budget);
      if (node.operator === '??') return l !== null && l !== undefined ? l : evalAst(node.right, env, budget);
      throw new Error(`Unsupported logical operator '${node.operator}'`);
    }
    case 'ConditionalExpression':
      return evalAst(node.test, env, budget)
        ? evalAst(node.consequent, env, budget)
        : evalAst(node.alternate, env, budget);
    case 'ChainExpression':
      return evalAst(node.expression, env, budget);
    case 'MemberExpression': {
      const obj = evalAst(node.object, env, budget);
      if (node.optional && (obj === null || obj === undefined)) return undefined;
      if (obj === null || obj === undefined) throw new Error('Cannot read property of null/undefined');
      const key = node.computed ? evalAst(node.property, env, budget) : node.property.name;
      if (BLOCKED_PROPS.has(String(key))) throw new Error(`Blocked property '${String(key)}'`);
      return obj[key];
    }
    case 'CallExpression': {
      const args = node.arguments.flatMap((a: any) =>
        a.type === 'SpreadElement' ? [...evalAst(a.argument, env, budget)] : [evalAst(a, env, budget)],
      );
      if (node.callee.type === 'MemberExpression') {
        const obj = evalAst(node.callee.object, env, budget);
        if (node.optional && (obj === null || obj === undefined)) return undefined;
        const key = node.callee.computed
          ? evalAst(node.callee.property, env, budget)
          : node.callee.property.name;
        if (BLOCKED_PROPS.has(String(key))) throw new Error(`Blocked property '${String(key)}'`);
        const fn = obj[key];
        if (typeof fn !== 'function') throw new Error(`'${String(key)}' is not a function`);
        return fn.apply(obj, args);
      }
      const fn = evalAst(node.callee, env, budget);
      if (node.optional && (fn === null || fn === undefined)) return undefined;
      if (typeof fn !== 'function') throw new Error('Callee is not a function');
      return fn(...args);
    }
    case 'ArrowFunctionExpression': {
      if (node.body.type === 'BlockStatement') {
        throw new Error('Arrow function body must be an expression (no block statements)');
      }
      const paramNames = node.params.map((p: any) => {
        if (p.type !== 'Identifier') throw new Error('Only simple identifier parameters are supported');
        return p.name as string;
      });
      return (...callArgs: unknown[]) => {
        const childEnv: Record<string, unknown> = { ...env };
        for (let i = 0; i < paramNames.length; i++) {
          childEnv[paramNames[i]!] = callArgs[i];
        }
        return evalAst(node.body, childEnv, budget);
      };
    }
    default:
      throw new Error(`Unsupported JS syntax: ${node.type}`);
  }
}

export function evalJsArrow(code: string, inputs: Record<string, unknown>, ctx: Record<string, unknown>): unknown {
  const ast: AnyNode = parseExpressionAt(code.trim(), 0, { ecmaVersion: 2022 });
  const budget = { steps: 0 };
  const fn = evalAst(ast, {}, budget);
  if (typeof fn !== 'function') {
    throw new Error('fn node code must evaluate to an arrow function (inputs, ctx) => ...');
  }
  return fn(Object.freeze({ ...inputs }), ctx);
}
