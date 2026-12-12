import type { JsonSchemaObject, JsonSchemaProperty, PortType } from './schema';

const VALID_JSON_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Recursively validate the shape of a user-authored JSON Schema definition. */
export function validateJsonSchemaDefinition(
  schema: unknown,
  path = 'schema',
  depth = 0,
): string[] {
  if (depth > 16) return [`${path}: schema exceeds maximum nesting depth (16)`];
  if (!isPlainObject(schema)) return [`${path}: schema must be an object`];
  const errors: string[] = [];

  if (typeof schema.type !== 'string' || !VALID_JSON_SCHEMA_TYPES.has(schema.type)) {
    return [`${path}.type: invalid JSON Schema type '${String(schema.type)}'`];
  }

  if (schema.enum !== undefined) {
    if (
      !Array.isArray(schema.enum) ||
      schema.enum.length === 0 ||
      !schema.enum.every((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    ) {
      errors.push(`${path}.enum: must be a non-empty array of string/number/boolean literals`);
    }
  }

  if (schema.type === 'object') {
    if (schema.properties !== undefined) {
      if (!isPlainObject(schema.properties)) {
        errors.push(`${path}.properties: must be an object`);
      } else {
        for (const [k, v] of Object.entries(schema.properties)) {
          errors.push(...validateJsonSchemaDefinition(v, `${path}.properties.${k}`, depth + 1));
        }
      }
    }
    if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || !schema.required.every((r) => typeof r === 'string')) {
        errors.push(`${path}.required: must be an array of property names`);
      }
    }
  }

  if (schema.type === 'array' && schema.items !== undefined) {
    errors.push(...validateJsonSchemaDefinition(schema.items, `${path}.items`, depth + 1));
  }

  return errors;
}

/** Map a validated JSON Schema property to a Dagger PortType. */
export function jsonSchemaPropertyToPortType(prop: JsonSchemaProperty): PortType {
  switch (prop.type) {
    case 'string':
      return 'text';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return 'json';
    case 'array': {
      const itemType = prop.items?.type;
      if (itemType === 'string') return 'list<text>';
      if (itemType === 'number' || itemType === 'integer') return 'list<number>';
      if (itemType === 'boolean') return 'list<boolean>';
      return 'list<json>';
    }
    default:
      return 'json';
  }
}

/** Pure runtime type check for any Dagger PortType (no dynamic code compilation). */
export function matchesPortType(value: unknown, type: PortType): boolean {
  switch (type) {
    case 'text':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'json':
      return (
        value !== undefined &&
        (isPlainObject(value) ||
          Array.isArray(value) ||
          value === null ||
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean')
      );
    case 'messages':
      return (
        Array.isArray(value) &&
        value.every(
          (m) =>
            isPlainObject(m) &&
            (m.role === 'system' || m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string',
        )
      );
    case 'list<text>':
      return Array.isArray(value) && value.every((x) => typeof x === 'string');
    case 'list<number>':
      return Array.isArray(value) && value.every((x) => typeof x === 'number' && Number.isFinite(x));
    case 'list<boolean>':
      return Array.isArray(value) && value.every((x) => typeof x === 'boolean');
    case 'list<json>':
      return Array.isArray(value);
  }
}

/** Zero-value default for dry-run mocks or omitted optional properties. */
export function defaultValueForPortType(type: PortType): unknown {
  switch (type) {
    case 'text':
      return '';
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'json':
      return {};
    case 'messages':
      return [];
    case 'list<text>':
    case 'list<number>':
    case 'list<boolean>':
    case 'list<json>':
      return [];
  }
}

/**
 * Pure recursive JSON Schema validator (avoids runtime code-gen libraries so the bundle
 * stays cleanly clear of Lumiverse's static install scanner).
 */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: JsonSchemaObject | JsonSchemaProperty,
  path = '$',
): string[] {
  const errors: string[] = [];

  if (schema.type === 'object') {
    if (!isPlainObject(value)) {
      return [`${path}: expected object, got ${Array.isArray(value) ? 'array' : typeof value}`];
    }
    const props = schema.properties ?? {};
    for (const req of schema.required ?? []) {
      if (!(req in value) || value[req] === undefined) {
        errors.push(`${path}.${req}: missing required property`);
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          errors.push(`${path}.${key}: unexpected additional property`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value && value[key] !== undefined) {
        errors.push(...validateAgainstJsonSchema(value[key], propSchema, `${path}.${key}`));
      }
    }
    return errors;
  }

  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') {
        errors.push(`${path}: expected string, got ${typeof value}`);
      }
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${path}: expected finite number, got ${typeof value}`);
      }
      break;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors.push(`${path}: expected integer, got ${String(value)}`);
      }
      break;
    case 'boolean':
      if (typeof value !== 'boolean') {
        errors.push(`${path}: expected boolean, got ${typeof value}`);
      }
      break;
    case 'array':
      if (!Array.isArray(value)) {
        errors.push(`${path}: expected array, got ${typeof value}`);
      } else if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          errors.push(...validateAgainstJsonSchema(value[i], schema.items, `${path}[${i}]`));
        }
      }
      break;
    default:
      errors.push(`${path}: unsupported schema type '${String((schema as { type?: unknown }).type)}'`);
      break;
  }

  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    errors.push(
      `${path}: expected one of [${schema.enum.map((v) => JSON.stringify(v)).join(', ')}], got ${JSON.stringify(value)}`,
    );
  }

  return errors;
}

/**
 * Recursively normalize a JSON Schema object for OpenAI `strict: true` structured output:
 * enforces `additionalProperties: false` and lists every property in `required`.
 */
export function normalizeSchemaForOpenAiStrict(schema: JsonSchemaObject): Record<string, unknown> {
  const walk = (node: JsonSchemaObject | JsonSchemaProperty): Record<string, unknown> => {
    const out: Record<string, unknown> = { type: node.type };
    if ('description' in node && node.description) out.description = node.description;
    if ('enum' in node && node.enum) out.enum = [...node.enum];
    if (node.type === 'object') {
      const props = node.properties ?? {};
      const nextProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) {
        nextProps[k] = walk(v);
      }
      out.properties = nextProps;
      out.required = Object.keys(props);
      out.additionalProperties = false;
    } else if (node.type === 'array' && node.items) {
      out.items = walk(node.items);
    }
    return out;
  };
  return walk(schema);
}

/**
 * Recursively normalize a JSON Schema object for Google Gemini (`responseSchema` / `responseJsonSchema`),
 * stripping `additionalProperties` which Gemini's OpenAPI subset rejects.
 */
export function normalizeSchemaForGemini(schema: JsonSchemaObject): Record<string, unknown> {
  const walk = (node: JsonSchemaObject | JsonSchemaProperty): Record<string, unknown> => {
    const out: Record<string, unknown> = { type: node.type };
    if ('description' in node && node.description) out.description = node.description;
    if ('enum' in node && node.enum) out.enum = [...node.enum];
    if (node.type === 'object') {
      const props = node.properties ?? {};
      const nextProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) {
        nextProps[k] = walk(v);
      }
      out.properties = nextProps;
      if (node.required && node.required.length > 0) out.required = [...node.required];
    } else if (node.type === 'array' && node.items) {
      out.items = walk(node.items);
    }
    return out;
  };
  return walk(schema);
}

/** Extract a JSON object from potentially markdown-fenced LLM output (for `json_object` fallback). */
export function extractJsonFromText(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      return JSON.parse(fenced[1].trim());
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Could not parse JSON object from model output');
  }
}
