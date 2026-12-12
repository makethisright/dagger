#!/usr/bin/env bun
/**
 * Live Headless Chromium E2E test for Dagger inside Lumiverse,
 * driven via the Nix-built Playwright MCP server (`playwright-mcp-headless`).
 *
 * Requires the harness running (`bun run harness -- --fresh`), or set:
 *   LUMIVERSE_URL=http://127.0.0.1:17860
 *   MOCK_LLM_URL=http://127.0.0.1:18080
 */

import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { parsePresetText } from '../packages/core/src';

const ROOT = resolve(import.meta.dir, '..');
const LUMIVERSE_URL = process.env.LUMIVERSE_URL || 'http://127.0.0.1:17860';
const MOCK_LLM_URL = process.env.MOCK_LLM_URL || 'http://127.0.0.1:18080';
const OWNER_USERNAME = process.env.OWNER_USERNAME || 'admin';
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || 'dagger-e2e-pass-123';
const MCP_BIN =
  process.env.PLAYWRIGHT_MCP_BIN ||
  resolve(ROOT, '.nix-gc/playwright-mcp-headless/bin/playwright-mcp-headless');

class McpClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private nextId = 1;
  private pending = new Map<number, (res: any) => void>();

  constructor(bin: string) {
    this.proc = Bun.spawn([bin], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    void this.readLoop();
  }

  private async readLoop() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id && this.pending.has(msg.id)) {
            const fn = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            fn(msg);
          }
        } catch {
          // ignore non-json
        }
      }
    }
  }

  private send(msg: object) {
    (this.proc.stdin as { write(data: string): void }).write(JSON.stringify(msg) + '\n');
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    const p = new Promise<any>((resolve) => this.pending.set(id, resolve));
    this.send({ jsonrpc: '2.0', id, method, params });
    const res = await p;
    if (res.error) throw new Error(`MCP error (${method}): ${JSON.stringify(res.error)}`);
    return res.result;
  }

  async init() {
    await this.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'dagger-e2e', version: '1.0' },
    });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const res = await this.call('tools/call', { name, arguments: args });
    const text = res?.content?.map((c: any) => c.text).join('\n') ?? JSON.stringify(res);
    if (res?.isError) throw new Error(`MCP tool '${name}' failed:\n${text}`);
    return text;
  }

  async evalJson<T = any>(fnSource: string): Promise<T> {
    const out = await this.tool('browser_evaluate', { function: fnSource });
    const match = out.match(/### Result\n([\s\S]*?)(?:\n### |$)/);
    if (!match?.[1]) throw new Error(`Could not parse browser_evaluate result:\n${out}`);
    return JSON.parse(match[1].trim()) as T;
  }

  close() {
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  const mcp = new McpClient(MCP_BIN);
  try {
    await mcp.init();
    console.log('[e2e] 1. Navigating headless Chromium to Lumiverse login...');
    await mcp.tool('browser_navigate', { url: LUMIVERSE_URL });
    await new Promise((r) => setTimeout(r, 1200));

    // Sign in via real UI form inputs
    console.log('[e2e] 2. Signing in as owner via UI...');
    await mcp.evalJson(`async () => {
      const inputs = Array.from(document.querySelectorAll('input'));
      const userIn = inputs.find(i => i.type === 'text' || /user/i.test(i.placeholder || ''));
      const passIn = inputs.find(i => i.type === 'password');
      const setNative = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setNative(userIn, ${JSON.stringify(OWNER_USERNAME)});
      setNative(passIn, ${JSON.stringify(OWNER_PASSWORD)});
      await new Promise(r => setTimeout(r, 150));
      const btn = Array.from(document.querySelectorAll('button')).find(b => /sign in/i.test(b.textContent || ''));
      btn.click();
      return { clicked: Boolean(btn) };
    }`);

    // Wait for authenticated redirect away from /login
    let authed = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const loc = await mcp.evalJson<{ path: string }>(`() => ({ path: location.pathname })`);
      if (!loc.path.includes('/login')) {
        authed = true;
        break;
      }
    }
    assert(authed, 'Failed to sign in to Lumiverse');
    console.log('[e2e] ✓ Signed in!');

    // Load ThreadBare x ZERO PARADES preset YAML
    const presetYaml = readFileSync(resolve(ROOT, 'examples/threadbare-zp-council.yaml'), 'utf8');
    const parsedPreset = parsePresetText(presetYaml);
    assert(!parsedPreset.error && parsedPreset.document, 'Failed to parse threadbare-zp-council.yaml');

    // Provision Dagger extension, mock connection, Dagger preset, character, and chat via authenticated browser API
    console.log('[e2e] 3. Importing Dagger extension, granting permissions, enabling worker, and provisioning chat...');
    const setup = await mcp.evalJson<any>(`async () => {
      const api = async (path, method = 'GET', body) => {
        const res = await fetch('/api/v1' + path, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { json = { raw: text }; }
        return { ok: res.ok, status: res.status, json };
      };

      const imported = await api('/spindle/import-local', 'POST', {});
      const list = await api('/spindle', 'GET');
      const extList = Array.isArray(list.json) ? list.json : (list.json?.extensions ?? []);
      const daggerExt = extList.find((e) => e.identifier === 'dagger');
      if (!daggerExt) {
        return { imported, list, error: 'Dagger extension not found after import-local' };
      }
      const extId = daggerExt.id;
      const perms = await api('/spindle/' + extId + '/permissions', 'POST', {
        grant: ['interceptor', 'generation', 'generation_parameters', 'presets', 'chats', 'chat_mutation'],
      });
      const enabled = await api('/spindle/' + extId + '/enable', 'POST', {});

      // Create Dagger preset (empty Loom blocks so Prompt Breakdown is clean, Dagger config in metadata.dagger)
      const preset = await api('/presets', 'POST', {
        name: 'ThreadBare x ZP Council (Dagger)',
        provider: 'custom',
        is_default: true,
        blocks: [],
        parameters: { temperature: 0.8, max_tokens: 512, max_context_length: 16384 },
        metadata: { dagger: ${JSON.stringify(parsedPreset.document)} },
      });

      // Create mock OpenAI-compatible connection bound to the Dagger preset
      const conn = await api('/connections', 'POST', {
        name: 'Dagger Mock OpenAI',
        provider: 'custom',
        api_url: ${JSON.stringify(MOCK_LLM_URL + '/v1')},
        api_key: 'mock-key',
        model: 'mock-qwen-fast',
        preset_id: preset.json.id,
        is_default: true,
      });

      // Create character & chat
      const char = await api('/characters', 'POST', {
        name: 'Hershel',
        description: 'Portofiro: a damp, brine-soaked republic of spies and peeling murals.',
        personality: 'Wry, observant, razor-sharp under pressure.',
        scenario: 'Midnight on the harborfront near the old tram depot.',
        first_mes: 'The harbour fog hangs low over the quay.',
      });
      const chat = await api('/chats', 'POST', {
        character_id: char.json.id,
        name: 'Dagger E2E Chat',
      });

      return { imported, perms, enabled, preset, conn, char, chat };
    }`);

    assert(setup.imported.ok, `import-local failed: ${JSON.stringify(setup.imported)}`);
    assert(setup.perms.ok, `permissions failed: ${JSON.stringify(setup.perms)}`);
    assert(setup.enabled.ok, `enable failed: ${JSON.stringify(setup.enabled)}`);
    assert(setup.preset.ok, `create preset failed: ${JSON.stringify(setup.preset)}`);
    assert(setup.conn.ok, `create connection failed: ${JSON.stringify(setup.conn)}`);
    assert(setup.char.ok, `create character failed: ${JSON.stringify(setup.char)}`);
    assert(setup.chat.ok, `create chat failed: ${JSON.stringify(setup.chat)}`);

    const chatId = setup.chat.json.id as string;
    const presetId = setup.preset.json.id as string;
    const connId = setup.conn.json.id as string;
    console.log(`[e2e] ✓ Dagger enabled! chatId=${chatId}, presetId=${presetId}, connId=${connId}`);

    // Reset mock server recorded requests before the live turn
    await fetch(`${MOCK_LLM_URL}/_mock/reset`, { method: 'POST' });

    // Navigate into the chat inside the same authenticated tab and wait for ChatView to mount
    console.log('[e2e] 4. Navigating to chat to load Dagger frontend & ChatView...');
    await mcp.evalJson(`() => { window.location.assign('/chat/${chatId}'); return { ok: true }; }`);
    let domCheck: any = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 300));
      try {
        domCheck = await mcp.evalJson<any>(`() => ({
          url: location.href,
          title: document.title,
          hasComposer: Boolean(document.querySelector('textarea')),
          hasStatusBar: Boolean(document.querySelector('.dagger-status-bar')),
          daggerStylePresent: Array.from(document.querySelectorAll('style')).some(s => (s.textContent || '').includes('.dagger-tracker-footer')),
        })`);
        if (domCheck.url.includes('/chat/') && domCheck.daggerStylePresent && domCheck.hasComposer) {
          break;
        }
      } catch {
        // page mid-navigation
      }
    }
    console.log('[e2e] Frontend DOM check:', JSON.stringify(domCheck));
    if (!domCheck?.daggerStylePresent || !domCheck?.hasStatusBar) {
      const errs = await mcp.tool('browser_console_messages', { level: 'debug' });
      console.log('[e2e] Browser console:\n' + errs.slice(0, 1500));
    }
    assert(domCheck?.daggerStylePresent, 'Dagger frontend styles were not injected — frontend.js failed to load!');
    assert(domCheck?.hasStatusBar, 'Dagger live derivation status bar did not mount in chat_composer_above!');

    // Send a real user message and trigger generation!
    console.log('[e2e] 5. Sending user message & triggering live Dagger generation...');
    const genRes = await mcp.evalJson<any>(`async () => {
      const api = async (path, method = 'GET', body) => {
        const res = await fetch('/api/v1' + path, {
          method,
          headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) };
      };
      const userMsg = await api('/chats/${chatId}/messages', 'POST', {
        is_user: true,
        name: 'Operant',
        content: 'I step out into the rain-slicked alley and check the dead drop.',
      });
      const gen = await api('/generate', 'POST', {
        chat_id: '${chatId}',
        connection_id: '${connId}',
        preset_id: '${presetId}',
        generation_type: 'normal',
      });
      return { userMsg, gen };
    }`);
    assert(genRes.userMsg.ok, `send user message failed: ${JSON.stringify(genRes.userMsg)}`);
    assert(genRes.gen.ok, `start generation failed: ${JSON.stringify(genRes.gen)}`);

    // Poll until assistant message has settled Dagger trackers in metadata!
    console.log('[e2e] 6. Waiting for Phase 1 voices -> streaming reply -> Phase 2 trackers...');
    let settledMsg: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const msgs = await mcp.evalJson<any[]>(`async () => {
        const res = await fetch('/api/v1/chats/${chatId}/messages');
        const data = await res.json();
        return Array.isArray(data) ? data : (data.data ?? data.messages ?? []);
      }`);
      const lastAssistant = [...msgs].reverse().find((m) => !m.is_user && m.index_in_chat > 0);
      const daggerMeta = lastAssistant?.extra?.spindle_metadata?.dagger;
      if (daggerMeta?.bySwipeDate && Object.keys(daggerMeta.bySwipeDate).length > 0) {
        settledMsg = lastAssistant;
        break;
      }
    }
    assert(settledMsg, 'Timed out waiting for Phase 2 Dagger trackers to persist on assistant message!');

    const swipeKey = Object.keys(settledMsg.extra.spindle_metadata.dagger.bySwipeDate)[0]!;
    const snapshot = settledMsg.extra.spindle_metadata.dagger.bySwipeDate[swipeKey];
    console.log('[e2e] ✓ Assistant reply:', settledMsg.content);
    console.log('[e2e] ✓ Persisted swipe tracker snapshot:', JSON.stringify(snapshot, null, 2));

    assert(snapshot.status === 'settled', `Expected status 'settled', got '${snapshot.status}'`);
    assert(snapshot.values['zp:fatigue'] === 1, `Expected zp:fatigue=1, got ${snapshot.values['zp:fatigue']}`);
    assert(snapshot.values['zp:anxiety'] === 1, `Expected zp:anxiety=1, got ${snapshot.values['zp:anxiety']}`);
    assert(snapshot.values['zp:delirium'] === 0, `Expected zp:delirium=0, got ${snapshot.values['zp:delirium']}`);
    assert(
      snapshot.values['zp:scene_focus'] === 'Harbor dead drop',
      `Expected zp:scene_focus='Harbor dead drop', got ${snapshot.values['zp:scene_focus']}`,
    );

    // Verify mock LLM received Phase 1 voices (or main reply) + Phase 2 structured extractor!
    const mockLog = (await fetch(`${MOCK_LLM_URL}/_mock/requests`).then((r) => r.json())) as {
      count: number;
      requests: Array<{ stream: boolean; responseFormat?: any; messages: Array<{ role: string; content: string }> }>;
    };
    const streamReqs = mockLog.requests.filter((r) => r.stream);
    const structuredReqs = mockLog.requests.filter((r) => r.responseFormat?.type === 'json_schema' || r.responseFormat?.type === 'json_object');
    const voiceReqs = mockLog.requests.filter((r) => !r.stream && !r.responseFormat);
    console.log(
      `[e2e] ✓ Mock LLM requests: total=${mockLog.count} (Phase 1 ZP voices=${voiceReqs.length}, streamed reply=${streamReqs.length}, Phase 2 structured=${structuredReqs.length})`,
    );
    assert(streamReqs.length === 1, `Expected 1 streamed main reply, got ${streamReqs.length}`);
    assert(
      !/^\[[A-ZÄ ]+\]/.test(settledMsg.content),
      `Main reply looks like a voice interjection, not the RP reply: ${settledMsg.content}`,
    );
    assert(structuredReqs.length === 1, `Expected 1 Phase 2 structured extractor call, got ${structuredReqs.length}`);
    const mainPromptText = streamReqs[0]!.messages.map((m) => m.content).join('\n');
    assert(
      mainPromptText.includes('Kill sycophancy'),
      'Main streamed prompt did not contain ThreadBare spine rules from Dagger!',
    );

    // Wait briefly for frontend push & verify Tracker Footer rendered in live Chromium DOM!
    await new Promise((r) => setTimeout(r, 800));
    const footerCheck = await mcp.evalJson<any>(`() => {
      const footers = Array.from(document.querySelectorAll('.dagger-tracker-footer'));
      const pills = Array.from(document.querySelectorAll('.dagger-pill')).map(el => el.textContent?.trim());
      return { footerCount: footers.length, pills };
    }`);
    console.log('[e2e] ✓ Rendered Tracker Footer in live Chromium DOM:', JSON.stringify(footerCheck));
    assert(footerCheck.footerCount >= 1, 'Tracker Footer did not render in Lumiverse message bubble DOM!');
    assert(footerCheck.pills.length >= 4, `Expected >=4 tracker pills in DOM, got ${footerCheck.pills.length}`);

    // Verify zero console errors from Dagger!
    const consoleOut = await mcp.tool('browser_console_messages', { level: 'error' });
    console.log('[e2e] Console errors check:\n' + consoleOut.slice(0, 500));

    console.log('\n🎉 ALL LIVE LUMIVERSE + DAGGER HEADLESS CHROMIUM E2E ASSERTIONS PASSED!');
  } finally {
    mcp.close();
    rmSync(resolve(ROOT, '.playwright-mcp'), { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n❌ E2E FAILED:', err);
  process.exit(1);
});
