import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDaggerBackend } from '../src/backend';
import { evaluateTargets, interpolate, parseJsonLoose } from '../src/engine';
import { parsePresetYaml } from '../src/parse-yaml';
import { findPrevTrackerValues, getSwipeDateKey } from '../src/trackers';
import type { DaggerPreset } from '../src/types';
import { validatePreset } from '../src/validate';

const ZP_PRESET_PATH = resolve(import.meta.dir, '../examples/threadbare-zp-council.yaml');

describe('Dagger lean v2 core', () => {
  test('validates ThreadBare x ZERO PARADES reference preset', () => {
    const preset = parsePresetYaml(readFileSync(ZP_PRESET_PATH, 'utf8'));
    const res = validatePreset(preset);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  test('detects missing references and cycles', () => {
    const bad: DaggerPreset = {
      schemaVersion: 1,
      modules: {
        m: {
          nodes: {
            a: { kind: 'fn', inputs: { b: 'b' }, code: '(i) => i.b' },
            b: { kind: 'fn', inputs: { a: 'a', missing: 'ghost' }, code: '(i) => i.a' },
            out: { kind: 'messages', inputs: { a: 'a' }, stable_prefix: [{ role: 'system', content: '{{a}}' }] },
          },
        },
      },
      entry: { reply: { messages: 'm:out' } },
    };
    const res = validatePreset(bad);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('missing node'))).toBe(true);
    expect(res.errors.some((e) => e.includes('Cycle detected'))).toBe(true);
  });

  test('single-pass interpolation never re-expands interpolated values', () => {
    const out = interpolate('Hello {{a}} {{b}}', { a: '{{b}}', b: 'WORLD' });
    expect(out).toBe('Hello {{b}} WORLD');
  });

  test('executes Phase 1 (triggerChance + fn + messages) and Phase 2 (json retry + clamp)', async () => {
    const preset = parsePresetYaml(readFileSync(ZP_PRESET_PATH, 'utf8'));
    let jsonAttempts = 0;

    const p1 = await evaluateTargets(['threadbare:reply_prompt'], {
      preset,
      phase: 'phase1',
      turnId: 't1',
      seed: 'seed-alpha',
      lumi: {
        char: 'Herschel',
        user: 'Operant',
        last_user_message: 'I check the brick under the wet bench.',
        history: [{ role: 'user', content: 'I check the brick under the wet bench.' }],
      },
      prevTrackers: { 'zp:fatigue': 0, 'zp:anxiety': 0, 'zp:delirium': 0, 'zp:scene_focus': 'Opening beat' },
      infer: async (req) => `[VOICE:${req.nodeId}] Watch the alley.`,
    });

    const messages = p1.outputs.get('threadbare:reply_prompt') as Array<{ role: string; content: string }>;
    expect(Array.isArray(messages)).toBe(true);
    expect(messages[0]!.content).toContain('Kill sycophancy');
    expect(Object.keys(p1.trace.nodes).length).toBeGreaterThan(5);
    expect(p1.trace.edges.length).toBeGreaterThan(5);

    const p2 = await evaluateTargets(['zp:calc_pressures', 'zp:pressure_extract'], {
      preset,
      phase: 'phase2',
      turnId: 't1:p2',
      seed: 'seed-alpha:p2',
      lumi: {},
      prevTrackers: { 'zp:fatigue': 1, 'zp:anxiety': 9, 'zp:delirium': 0, 'zp:scene_focus': 'Opening beat' },
      replyText: 'You sprint across the dock while sirens wail.',
      initialOutputs: p1.outputs,
      infer: async () => {
        jsonAttempts++;
        if (jsonAttempts === 1) return 'not valid json';
        return '```json\n{"ftg_delta": 2, "anx_delta": 5, "del_delta": -1, "scene_focus": "Harbor dead drop"}\n```';
      },
    });

    expect(jsonAttempts).toBe(2);
    expect(p2.outputs.get('zp:calc_pressures')).toEqual({ fatigue: 3, anxiety: 10, delirium: 0 });
    expect((p2.outputs.get('zp:pressure_extract') as any).scene_focus).toBe('Harbor dead drop');
  });

  test('swipe_dates disambiguates same-second timestamps and finds prev trackers', () => {
    expect(getSwipeDateKey([1000, 1000, 2000], 0)).toBe('1000');
    expect(getSwipeDateKey([1000, 1000, 2000], 1)).toBe('1000#1');
    expect(getSwipeDateKey([1000, 1000, 2000], 2)).toBe('2000');

    const preset = parsePresetYaml(readFileSync(ZP_PRESET_PATH, 'utf8'));
    const prev = findPrevTrackerValues(
      [
        {
          id: 'm1',
          is_user: false,
          swipe_id: 1,
          swipe_dates: [1000, 2000],
          extra: {
            spindle_metadata: {
              dagger: {
                schemaVersion: 1,
                bySwipeDate: {
                  '2000': {
                    swipeDateKey: '2000',
                    status: 'settled',
                    values: { 'zp:fatigue': 4, 'zp:anxiety': 2 },
                  },
                },
              },
            },
          },
        },
      ],
      preset,
    );
    expect(prev['zp:fatigue']).toBe(4);
    expect(prev['zp:anxiety']).toBe(2);
    expect(prev['zp:delirium']).toBe(0);
  });

  test('parseJsonLoose handles fenced JSON', () => {
    expect(parseJsonLoose('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  test('slim Phase 2 -> Turn N+1 barrier awaits in-flight tracker job before Turn 2', async () => {
    const preset = parsePresetYaml(readFileSync(ZP_PRESET_PATH, 'utf8'));
    let interceptorFn: any;
    const handlers = new Map<string, (...args: any[]) => void>();
    const updatedMessages: any[] = [];
    let releasePhase2!: () => void;
    const phase2Gate = new Promise<void>((r) => {
      releasePhase2 = r;
    });

    const chatMsgs: any[] = [
      { id: 'u1', is_user: true, content: 'Hello', swipe_id: 0, swipe_dates: [100] },
      { id: 'a1', is_user: false, content: 'Reply 1', swipes: ['Reply 1'], swipe_id: 0, swipe_dates: [200], extra: {} },
    ];

    const fakeSpindle: any = {
      registerInterceptor: (fn: any) => {
        interceptorFn = fn;
        return () => {};
      },
      on: (evt: string, fn: any) => {
        handlers.set(evt, fn);
        return () => {};
      },
      onFrontendMessage: () => () => {},
      sendToFrontend: () => {},
      storage: { read: async () => '{}', write: async () => {} },
      chat: {
        getMessages: async () => chatMsgs,
        updateMessage: async (_chatId: string, msgId: string, patch: any) => {
          const target = chatMsgs.find((m) => m.id === msgId);
          const daggerMeta = patch.ownMetadata ?? patch.metadata?.dagger;
          target.extra = { spindle_metadata: { dagger: daggerMeta } };
          updatedMessages.push(daggerMeta);
        },
      },
      generate: {
        raw: async (req: any) => {
          if (req.parameters?.response_format?.type === 'json_object') {
            await phase2Gate;
            return { content: '{"ftg_delta": 3, "anx_delta": 1, "del_delta": 0, "scene_focus": "Pier 4"}' };
          }
          return { content: '[SENSORS] Cold iron.' };
        },
      },
    };

    createDaggerBackend(fakeSpindle);

    // Turn 1 Phase 1 -> GENERATION_STARTED -> GENERATION_ENDED (starts Phase 2, blocked on gate)
    await interceptorFn([{ role: 'user', content: 'Hello', __isChatHistory: true }], {
      userId: 'u',
      chatId: 'c1',
      generationId: 'g1',
      isDryRun: false,
      presetMetadata: preset,
      signal: new AbortController().signal,
    });
    handlers.get('GENERATION_STARTED')!({ generationId: 'g1', targetMessageId: 'a1', targetSwipeId: 0 });
    handlers.get('GENERATION_ENDED')!({ generationId: 'g1', messageId: 'a1' });

    // Start Turn 2 immediately while Phase 2 is still in flight
    let turn2Done = false;
    const turn2Promise = interceptorFn([{ role: 'user', content: 'Next', __isChatHistory: true }], {
      userId: 'u',
      chatId: 'c1',
      generationId: 'g2',
      isDryRun: false,
      presetMetadata: preset,
      signal: new AbortController().signal,
    }).then((res: any) => {
      turn2Done = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(turn2Done).toBe(false);

    releasePhase2();
    const turn2Res = await turn2Promise;
    expect(turn2Done).toBe(true);
    expect(updatedMessages.length).toBe(1);
    expect(updatedMessages[0].bySwipeDate['200'].values['zp:fatigue']).toBe(3);
    expect(Array.isArray(turn2Res.messages)).toBe(true);
  });
});
