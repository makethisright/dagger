import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parsePresetText, validatePresetDocument } from '@dagger/core';

const ROOT = resolve(import.meta.dir, '../../..');

describe('Reference preset & Spindle backend bundle safety', () => {
  test('examples/threadbare-zp-council.yaml passes strict validation with zero cache warnings', () => {
    const yaml = readFileSync(resolve(ROOT, 'examples/threadbare-zp-council.yaml'), 'utf8');
    const parsed = parsePresetText(yaml);
    expect(parsed.error).toBeUndefined();
    const res = validatePresetDocument(parsed.document);
    expect(res.diagnostics).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.plan?.phase1Nodes.size).toBeGreaterThan(5);
    expect(res.plan?.postTrackers).toEqual([
      'zp:fatigue',
      'zp:anxiety',
      'zp:delirium',
      'zp:scene_focus',
    ]);
  });

  test('spindle.json has identifier="dagger" and requested_capabilities=[]', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'spindle.json'), 'utf8'));
    expect(manifest.identifier).toBe('dagger');
    expect(manifest.requested_capabilities).toEqual([]);
    expect(manifest.permissions).toContain('interceptor');
    expect(manifest.permissions).toContain('generation');
    expect(manifest.permissions).toContain('chat_mutation');
  });

  test('built dist/backend.js contains zero Spindle-blocked backend capabilities', async () => {
    const build = await Bun.build({
      entrypoints: [resolve(ROOT, 'packages/plugin/src/backend.ts')],
      target: 'bun',
    });
    expect(build.success).toBe(true);
    const code = await build.outputs[0]!.text();

    // Forbidden Spindle backend patterns (with requested_capabilities: [])
    const forbidden: Array<[string, RegExp]> = [
      ['eval()', /\beval\s*\(/],
      ['Function constructor', /\bnew\s+Function\b/],
      ['atob()', /\batob\s*\(/],
      ['Buffer base64', /Buffer\.from\([^)]*['"]base64['"]/],
      ['node:fs', /['"](?:node:)?fs(?:\/promises)?['"]/],
      ['child_process', /['"](?:node:)?child_process['"]/],
      ['bun:sqlite', /['"]bun:sqlite['"]/],
      ['process.env', /\bprocess\.env\b/],
      ['process.exit', /\bprocess\.exit\b/],
      ['Bun.spawn / Bun.file', /\bBun\.(?:spawn|file|write)\b/],
    ];

    for (const [label, pattern] of forbidden) {
      expect(pattern.test(code), `Backend bundle must not contain ${label}`).toBe(false);
    }
  });
});
