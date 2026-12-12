import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { DaggerPresetDocument } from './schema';

export interface ParseResult {
  document?: unknown;
  error?: string;
}

/**
 * Parse a Dagger canonical preset document from YAML 1.2 (Core Schema) or JSON.
 * YAML 1.2 Core Schema ensures `off`, `on`, `yes`, `no` stay strings instead of booleans.
 */
export function parsePresetText(text: string): ParseResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return { error: 'Document is empty' };
  }
  try {
    if (trimmed.startsWith('{')) {
      return { document: JSON.parse(trimmed) };
    }
    const parsed = parseYaml(text, {
      schema: 'core',
      uniqueKeys: true,
      strict: true,
    });
    return { document: parsed };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function serializePresetYaml(doc: DaggerPresetDocument): string {
  return stringifyYaml(doc, {
    indent: 2,
    lineWidth: 100,
  });
}

export function serializePresetJson(doc: DaggerPresetDocument): string {
  return JSON.stringify(doc, null, 2);
}
