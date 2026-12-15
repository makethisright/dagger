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
import { parsePresetYaml } from '../src/parse-yaml';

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
    console.log('[e2e] Signed in!');

    const presetYaml = readFileSync(resolve(ROOT, 'examples/threadbare-zp-council.yaml'), 'utf8');
    const parsedPreset = parsePresetYaml(presetYaml);
    parsedPreset.rawYaml = presetYaml;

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
      if (!daggerExt) return { imported, list, error: 'Dagger extension not found after import-local' };
      const extId = daggerExt.id;
      const perms = await api('/spindle/' + extId + '/permissions', 'POST', {
        grant: ['interceptor', 'generation', 'generation_parameters', 'presets', 'chats', 'chat_mutation'],
      });
      const enabled = await api('/spindle/' + extId + '/enable', 'POST', {});

      // Use the existing active Default preset (which has real Loom blocks) so we test
      // configuring Dagger directly through the Preset Editor UI!
      const presetsRes = await api('/presets', 'GET');
      const presetList = Array.isArray(presetsRes.json)
        ? presetsRes.json
        : (presetsRes.json?.data ?? presetsRes.json?.presets ?? []);
      const defaultPreset = presetList.find((p) => p.name === 'Default') || presetList[0];
      const preset = defaultPreset
        ? { ok: true, status: 200, json: defaultPreset }
        : await api('/presets', 'POST', {
            name: 'Default',
            provider: 'custom',
            is_default: true,
            blocks: [],
            parameters: { temperature: 0.8, max_tokens: 512, max_context_length: 16384 },
          });

      const conn = await api('/connections', 'POST', {
        name: 'Dagger Mock OpenAI',
        provider: 'custom',
        api_url: ${JSON.stringify(MOCK_LLM_URL + '/v1')},
        api_key: 'mock-key',
        model: 'mock-qwen-fast',
        preset_id: preset.json.id,
        is_default: true,
      });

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

      // Create a global World Book with a constant entry to verify Dagger captures & suppresses native WI
      const wb = await api('/world-books', 'POST', { name: 'Portofiro Lore (E2E)' });
      const wbEntry = wb.ok && wb.json?.id
        ? await api('/world-books/' + wb.json.id + '/entries', 'POST', {
            keys: ['portofiro'],
            content: 'PORTOFIRO_WI_SENTINEL: The tram bells ring twice before fog curfew.',
            constant: true,
            enabled: true,
          })
        : { ok: false };
      const wbGlobal = wb.ok && wb.json?.id
        ? await api('/settings/globalWorldBooks', 'PUT', { value: [wb.json.id] })
        : { ok: false };

      return { imported, perms, enabled, preset, conn, char, chat, wb, wbEntry, wbGlobal };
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
    await fetch(`${MOCK_LLM_URL}/_mock/reset`, { method: 'POST' });

    console.log(`[e2e] 4. Opening chat /chat/${chatId} and configuring Dagger via Preset Editor UI...`);
    await mcp.tool('browser_navigate', { url: `${LUMIVERSE_URL}/chat/${chatId}` });
    await new Promise((r) => setTimeout(r, 1500));

    // Open Preset Editor (Loom) from UI and switch to Dagger tab
    const uiConfig = await mcp.evalJson<any>(`async () => {
      const findBtn = (re) => Array.from(document.querySelectorAll('button, [role="tab"]'))
        .find(el => re.test((el.textContent || el.getAttribute('title') || el.getAttribute('aria-label') || '').trim()));

      // Open right drawer / Loom presets if not already visible
      const loomBtn = findBtn(/^(loom|presets?)$/i) || findBtn(/preset|loom/i);
      if (loomBtn) loomBtn.click();
      await new Promise(r => setTimeout(r, 600));

      // Before enabling Dagger: tablist is visible, Dagger tab is hidden, block list is visible
      const checkbox = document.querySelector('.dagger-enabled');
      const daggerTabBefore = findBtn(/^dagger$/i);
      const tablistBefore = Boolean(document.querySelector('[role="tablist"]'));
      const daggerHiddenBefore = daggerTabBefore
        ? getComputedStyle(daggerTabBefore).display === 'none'
        : false;
      const blockListBefore = document.querySelector('[class*="blockList"]');
      const blocksVisibleBefore = blockListBefore
        ? getComputedStyle(blockListBefore).display !== 'none'
        : false;

      if (!checkbox) {
        return { foundToggle: false, tablistBefore };
      }

      // Toggle Enable Dagger ON from the main preset tab
      checkbox.click();
      await new Promise(r => setTimeout(r, 400));

      const daggerTab = findBtn(/^dagger$/i);
      const daggerVisibleAfter = daggerTab
        ? getComputedStyle(daggerTab).display !== 'none'
        : false;
      const blocksHiddenAfter = blockListBefore
        ? getComputedStyle(blockListBefore).display === 'none'
        : false;

      if (!daggerTab || !daggerVisibleAfter) {
        return { foundToggle: true, foundTab: false, tablistBefore, daggerHiddenBefore, daggerVisibleAfter, blocksHiddenAfter };
      }
      daggerTab.click();
      await new Promise(r => setTimeout(r, 400));

      const textarea = document.querySelector('.dagger-yaml');
      if (!textarea) {
        return { foundTab: true, foundEditor: false };
      }

      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(textarea, ${JSON.stringify(presetYaml)});
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 150));

      const validateBtn = document.querySelector('.dagger-validate-btn');
      if (validateBtn) validateBtn.click();
      await new Promise(r => setTimeout(r, 800));

      const diag = document.querySelector('.dagger-diag')?.textContent?.trim() || '';
      const slotRows = document.querySelectorAll('.dagger-slot-row').length;
      const checked = checkbox.checked;

      // Wait for host preset auto-save to flush
      await new Promise(r => setTimeout(r, 1000));
      const savedRes = await fetch('/api/v1/presets/${presetId}');
      const savedPreset = await savedRes.json();
      return {
        foundTab: true,
        foundEditor: true,
        tablistBefore,
        daggerHiddenBefore,
        blocksVisibleBefore,
        daggerVisibleAfter,
        blocksHiddenAfter,
        checked,
        diag,
        slotRows,
        persistedEnabled: savedPreset?.metadata?.dagger?.enabled === true,
      };
    }`);
    console.log('[e2e] Preset Editor UI result:', JSON.stringify(uiConfig));
    assert(uiConfig.tablistBefore === true, 'Tablist should stay mounted when Dagger is off (no layout jump)');
    assert(uiConfig.daggerHiddenBefore === true, 'Dagger tab button should be hidden when Dagger is off');
    assert(uiConfig.blocksVisibleBefore === true, 'Block list should be visible when Dagger is off');
    assert(uiConfig.daggerVisibleAfter === true, 'Dagger tab button should appear when Dagger is enabled');
    assert(uiConfig.blocksHiddenAfter === true, 'Block list should hide when Dagger is enabled');
    assert(uiConfig.foundTab, `Could not find Dagger tab in Preset Editor UI: ${JSON.stringify(uiConfig)}`);
    assert(uiConfig.foundEditor, 'Dagger editor controls did not mount inside Dagger tab');
    assert(uiConfig.checked === true, 'Dagger checkbox did not auto-check from YAML enabled: true');
    assert(uiConfig.diag.includes('Valid Dagger preset'), `Unexpected diagnostic: ${uiConfig.diag}`);
    assert(uiConfig.slotRows === 2, `Expected exactly 2 slot rows (no duplicates), got ${uiConfig.slotRows}`);
    assert(uiConfig.persistedEnabled === true, 'Preset Editor Dagger tab did not persist metadata.dagger.enabled=true to server!');

    console.log('[e2e] 5. Checking Prompt Breakdown (dry-run) shows Dagger blocks and fires 0 LLM calls...');
    const dryRun = await mcp.evalJson<any>(`async () => {
      const res = await fetch('/api/v1/generate/dry-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: '${chatId}',
          connection_id: '${connId}',
          preset_id: '${presetId}',
          generation_type: 'normal',
        }),
      });
      return { ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) };
    }`);
    assert(dryRun.ok, `dry-run failed: ${JSON.stringify(dryRun)}`);
    const mockAfterDryRun = (await fetch(`${MOCK_LLM_URL}/_mock/requests`).then((r) => r.json())) as { count: number };
    assert(mockAfterDryRun.count === 0, `Dry-run fired ${mockAfterDryRun.count} live LLM calls (expected 0)!`);
    const breakdown = (dryRun.json?.breakdown ?? dryRun.json?.tokenCount?.breakdown ?? []) as Array<{
      type?: string;
      name?: string;
      content?: string;
    }>;
    const daggerEntries = breakdown.filter((b) => b.type === 'extension' && (b as any).extensionId === 'dagger');
    const nativeWiEntries = breakdown.filter((b) => b.type === 'world_info');
    console.log('[e2e] Prompt Breakdown Dagger entries:', JSON.stringify(daggerEntries.map((e) => e.name)));
    console.log('[e2e] Prompt Breakdown native WI count:', nativeWiEntries.length);
    assert(
      nativeWiEntries.length === 0,
      `Expected 0 native world_info entries in Prompt Breakdown (should be captured by Dagger), got ${nativeWiEntries.length}`,
    );
    assert(
      daggerEntries.length >= 2,
      `Expected >=2 Dagger entries in Prompt Breakdown, got ${daggerEntries.length}: ${JSON.stringify(breakdown)}`,
    );
    const dryRunMsgs = (dryRun.json?.messages ?? []) as Array<{ content?: string }>;
    const dryRunAllText = dryRunMsgs.map((m) => String(m.content || '')).join('\n');
    assert(
      dryRunAllText.includes('Kill sycophancy'),
      'Dry-run assembled messages did not contain ThreadBare spine rules!',
    );
    assert(
      dryRunAllText.includes('Hershel') && dryRunAllText.includes('Portofiro') && dryRunAllText.includes('Midnight on the harborfront'),
      `Dry-run macros did not resolve character fields! Got:\n${dryRunAllText.slice(0, 800)}`,
    );
    assert(
      daggerEntries.some((e) => String(e.content || '').includes('PORTOFIRO_WI_SENTINEL')),
      `Expected captured World Info inside a Dagger breakdown entry, got: ${JSON.stringify(daggerEntries)}`,
    );

    console.log('[e2e] 6. Sending user message and triggering live Dagger generation...');
    const genRes = await mcp.evalJson<any>(`async () => {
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
      const userMsg = await api('/chats/${chatId}/messages', 'POST', {
        name: 'User',
        is_user: true,
        content: 'I check the loose brick behind the wet tram bench for the dead drop.',
      });
      const gen = await api('/generate', 'POST', {
        chat_id: '${chatId}',
        connection_id: '${connId}',
        preset_id: '${presetId}',
        generation_type: 'normal',
      });
      return { userMsg, gen };
    }`);
    assert(genRes.userMsg.ok, `create user message failed: ${JSON.stringify(genRes.userMsg)}`);
    assert(genRes.gen.ok, `start generation failed: ${JSON.stringify(genRes.gen)}`);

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
    console.log('[e2e] Assistant reply:', settledMsg.content);
    console.log('[e2e] Persisted swipe tracker snapshot:', JSON.stringify(snapshot.values));

    assert(snapshot.status === 'settled', `Expected status 'settled', got '${snapshot.status}'`);
    assert(snapshot.values['zp:fatigue'] === 1, `Expected zp:fatigue=1, got ${snapshot.values['zp:fatigue']}`);
    assert(snapshot.values['zp:anxiety'] === 1, `Expected zp:anxiety=1, got ${snapshot.values['zp:anxiety']}`);
    assert(snapshot.values['zp:delirium'] === 0, `Expected zp:delirium=0, got ${snapshot.values['zp:delirium']}`);
    assert(
      snapshot.values['zp:scene_focus'] === 'Harbor dead drop',
      `Expected zp:scene_focus='Harbor dead drop', got ${snapshot.values['zp:scene_focus']}`,
    );
    assert(snapshot.trace && Object.keys(snapshot.trace.nodes).length > 0, 'Expected TurnTrace persisted on snapshot');

    const mockLog = (await fetch(`${MOCK_LLM_URL}/_mock/requests`).then((r) => r.json())) as {
      count: number;
      requests: Array<{ stream: boolean; responseFormat?: any; messages: Array<{ role: string; content: string }> }>;
    };
    const streamReqs = mockLog.requests.filter((r) => r.stream);
    const jsonReqs = mockLog.requests.filter((r) => r.responseFormat?.type === 'json_object');
    const voiceReqs = mockLog.requests.filter((r) => !r.stream && !r.responseFormat);
    console.log(
      `[e2e] Mock LLM requests: total=${mockLog.count} (Phase 1 voices=${voiceReqs.length}, streamed reply=${streamReqs.length}, Phase 2 json=${jsonReqs.length})`,
    );
    assert(streamReqs.length === 1, `Expected 1 streamed main reply, got ${streamReqs.length}`);
    assert(jsonReqs.length === 1, `Expected 1 Phase 2 json extractor call, got ${jsonReqs.length}`);
    const mainPromptText = streamReqs[0]!.messages.map((m) => m.content).join('\n');
    assert(mainPromptText.includes('Kill sycophancy'), 'Main streamed prompt did not contain ThreadBare spine rules!');

    await new Promise((r) => setTimeout(r, 800));
    const footerCheck = await mcp.evalJson<any>(`() => {
      const footers = Array.from(document.querySelectorAll('.dagger-tracker-footer'));
      const pills = Array.from(document.querySelectorAll('.dagger-pill')).map(el => el.textContent?.trim());
      return { footerCount: footers.length, pills };
    }`);
    console.log('[e2e] Rendered Tracker Footer in Chromium DOM:', JSON.stringify(footerCheck));
    assert(footerCheck.footerCount >= 1, 'Tracker Footer did not render in Lumiverse message bubble DOM!');
    assert(footerCheck.pills.length >= 4, `Expected >=4 tracker pills in DOM, got ${footerCheck.pills.length}`);

    console.log('\nALL LIVE LUMIVERSE + DAGGER LEAN V2 E2E ASSERTIONS PASSED!');
  } finally {
    mcp.close();
    rmSync(resolve(ROOT, '.playwright-mcp'), { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nE2E FAILED:', err);
  process.exit(1);
});
