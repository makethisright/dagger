import {
  isPlainObject,
  parsePresetText,
  serializePresetYaml,
  validatePresetDocument,
  type DaggerPresetDocument,
  type Diagnostic,
  type SlotBinding,
  type TurnTrace,
} from '@dagger/core';
import type { SpindleFrontendContext } from 'lumiverse-spindle-types';
import type {
  BackendToFrontendMessage,
  ChatMessageTrackersSummary,
  ConnectionSummary,
  FrontendToBackendMessage,
} from './protocol';

const DEFAULT_STARTER_YAML = `schemaVersion: 1
enabled: true
meta:
  name: "New Dagger Preset"
  description: "Minimal prefix-stable DAG prompt."
slots:
  fast:
    tier: fast
modules:
  core:
    namespace: core
    nodes:
      prompt:
        kind: messages
        inputs:
          description: lumi:description
          persona: lumi:persona
        stable_prefix:
          - role: system
            content: "{{description}}\\n\\n{{persona}}"
        budgeted_history:
          source: lumi:history
          reserveTokens: 1500
          chunkDropMessages: 6
entry:
  reply:
    messages: core:prompt
  trackers: "*"
`;

const DAGGER_STYLES = `
.dagger-panel { display: flex; flex-direction: column; gap: 12px; padding: 12px; font-size: 13px; color: var(--text-primary, inherit); }
.dagger-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dagger-between { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dagger-btn { padding: 5px 10px; border-radius: 6px; border: 1px solid var(--border-color, rgba(128,128,128,0.35)); background: var(--bg-secondary, rgba(128,128,128,0.12)); color: inherit; cursor: pointer; font-size: 12px; }
.dagger-btn:hover { filter: brightness(1.1); }
.dagger-btn-primary { background: var(--accent, #6366f1); color: #fff; border-color: transparent; }
.dagger-textarea { width: 100%; min-height: 320px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.45; padding: 10px; border-radius: 8px; border: 1px solid var(--border-color, rgba(128,128,128,0.35)); background: var(--bg-input, rgba(0,0,0,0.2)); color: inherit; resize: vertical; box-sizing: border-box; }
.dagger-diag-list { display: flex; flex-direction: column; gap: 4px; max-height: 160px; overflow: auto; }
.dagger-diag-err { color: #f87171; font-family: ui-monospace, monospace; font-size: 12px; }
.dagger-diag-warn { color: #fbbf24; font-family: ui-monospace, monospace; font-size: 12px; }
.dagger-diag-ok { color: #4ade80; font-size: 12px; }
.dagger-slot-grid { display: grid; grid-template-columns: minmax(110px, auto) 1fr; gap: 8px; align-items: center; }
.dagger-select { padding: 5px 8px; border-radius: 6px; border: 1px solid var(--border-color, rgba(128,128,128,0.35)); background: var(--bg-input, rgba(0,0,0,0.2)); color: inherit; font-size: 12px; }
.dagger-status-bar { display: none; align-items: center; gap: 8px; padding: 6px 12px; margin: 4px 8px; border-radius: 8px; font-size: 12px; border: 1px solid var(--border-color, rgba(128,128,128,0.3)); background: var(--bg-secondary, rgba(128,128,128,0.14)); }
.dagger-status-bar.visible { display: flex; }
.dagger-status-bar.warning { border-color: rgba(251, 191, 36, 0.55); }
.dagger-status-bar.error { border-color: rgba(248, 113, 113, 0.55); color: #f87171; }
.dagger-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent, #6366f1); animation: dagger-pulse 1.1s ease-in-out infinite; flex-shrink: 0; }
@keyframes dagger-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
.dagger-tracker-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; padding-top: 6px; border-top: 1px dashed var(--border-color, rgba(128,128,128,0.25)); font-size: 11px; }
.dagger-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border-color, rgba(128,128,128,0.35)); background: var(--bg-secondary, rgba(128,128,128,0.12)); cursor: pointer; }
.dagger-pill:hover { border-color: var(--accent, #6366f1); }
.dagger-pill.err { border-color: rgba(248, 113, 113, 0.7); color: #f87171; }
.dagger-badge { padding: 1px 6px; border-radius: 4px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; background: rgba(128,128,128,0.2); }
.dagger-badge.stale { background: rgba(251, 191, 36, 0.25); color: #fbbf24; }
.dagger-badge.stopped { background: rgba(248, 113, 113, 0.2); color: #f87171; }
.dagger-trace-card { border: 1px solid var(--border-color, rgba(128,128,128,0.25)); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; }
.dagger-trace-node { font-family: ui-monospace, monospace; font-size: 11px; padding: 4px 6px; border-radius: 4px; background: rgba(128,128,128,0.08); }
.dagger-pre { margin: 4px 0 0; white-space: pre-wrap; word-break: break-word; font-size: 11px; opacity: 0.85; max-height: 140px; overflow: auto; }
`;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTrackerValue(val: unknown): string {
  if (typeof val === 'string') return val.length > 48 ? val.slice(0, 48) + '…' : val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    const s = JSON.stringify(val);
    return s.length > 48 ? s.slice(0, 48) + '…' : s;
  } catch {
    return String(val);
  }
}

export function setup(ctx: SpindleFrontendContext): () => void {
  const cleanups: Array<() => void> = [];
  cleanups.push(ctx.dom.addStyle(DAGGER_STYLES));

  const send = (msg: FrontendToBackendMessage) => ctx.sendToBackend(msg);

  let connections: ConnectionSummary[] = [];
  let slotBindings: Record<string, SlotBinding> = {};
  let traces: TurnTrace[] = [];
  let chatTrackers: Record<string, ChatMessageTrackersSummary> = {};
  const injectedFooters = new Map<string, Element>();
  const pendingExports = new Map<string, (res: { fileId?: string; error?: string }) => void>();

  // -------------------------------------------------------------------------
  // 1. Live Derivation Status Bar (`chat_composer_above`)
  // -------------------------------------------------------------------------
  const statusMount = ctx.ui.mount('chat_composer_above');
  const statusBar = ctx.dom.createElement('div', { class: 'dagger-status-bar' });
  statusBar.innerHTML = `<span class="dagger-dot"></span><span class="dagger-status-text"></span>`;
  statusMount.appendChild(statusBar);
  const statusTextEl = statusBar.querySelector('.dagger-status-text') as HTMLElement;

  const setStatusBar = (state: 'running' | 'idle' | 'warning' | 'error', label: string) => {
    statusBar.classList.remove('visible', 'warning', 'error');
    if (state === 'idle' || !label) return;
    statusBar.classList.add('visible');
    if (state === 'warning') statusBar.classList.add('warning');
    if (state === 'error') statusBar.classList.add('error');
    statusTextEl.textContent = label;
  };

  // -------------------------------------------------------------------------
  // 2. Per-Message Tracker Footer (virtualizer-safe via `ctx.dom.inject`)
  // -------------------------------------------------------------------------
  const renderFooterForMessage = (messageId: string, summary: ChatMessageTrackersSummary) => {
    const existing = injectedFooters.get(messageId);
    if (existing) {
      ctx.dom.uninject(existing);
      injectedFooters.delete(messageId);
    }

    const bubble = ctx.dom.findMessageElement(messageId);
    if (!bubble) return;

    const { snapshot, swipeKey, isStale } = summary;
    const entries = Object.entries(snapshot.values ?? {});
    const statusBadges: string[] = [];
    if (snapshot.status === 'stopped') {
      statusBadges.push(`<span class="dagger-badge stopped">stopped</span>`);
    } else if (snapshot.status === 'partial') {
      statusBadges.push(`<span class="dagger-badge stopped">partial</span>`);
    }
    if (isStale) {
      statusBadges.push(`<span class="dagger-badge stale">stale (edited)</span>`);
    }

    const pillsHtml = entries
      .map(([fqn, val]) => {
        const shortName = fqn.includes(':') ? fqn.split(':')[1]! : fqn;
        const hasErr = Boolean(snapshot.errors?.[fqn]);
        const title = hasErr
          ? `${fqn} (error: ${snapshot.errors![fqn]!.message}) — click to edit`
          : `${fqn} — click to edit`;
        return `<button type="button" class="dagger-pill${hasErr ? ' err' : ''}" data-tracker="${escapeHtml(fqn)}" title="${escapeHtml(title)}"><strong>${escapeHtml(shortName)}:</strong> <span>${escapeHtml(formatTrackerValue(val))}</span></button>`;
      })
      .join('');

    const actionLabel = snapshot.status === 'stopped' ? 'Extract trackers' : 'Re-run trackers';
    const html = `<div class="dagger-tracker-footer">
      ${statusBadges.join('')}
      ${pillsHtml}
      <button type="button" class="dagger-btn" data-action="rerun">${actionLabel}</button>
    </div>`;

    const wrapper = ctx.dom.inject(bubble, html, 'beforeend');
    injectedFooters.set(messageId, wrapper);

    wrapper.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement | null;
      const pill = target?.closest<HTMLElement>('[data-tracker]');
      if (pill) {
        const fqn = pill.dataset.tracker!;
        const current = snapshot.values[fqn];
        const modal = ctx.ui.showModal({ title: `Edit tracker: ${fqn}` });
        const serialized =
          typeof current === 'string' ? current : JSON.stringify(current, null, 2);
        modal.root.innerHTML = `<div class="dagger-panel">
          <label>Value (JSON for numbers/booleans/lists/objects, or plain text):</label>
          <textarea class="dagger-textarea" style="min-height:100px">${escapeHtml(serialized)}</textarea>
          <div class="dagger-diag-err" data-err="1"></div>
          <div class="dagger-row">
            <button type="button" class="dagger-btn dagger-btn-primary" data-save="1">Save</button>
            <button type="button" class="dagger-btn" data-cancel="1">Cancel</button>
          </div>
        </div>`;
        modal.root.querySelector('[data-cancel]')?.addEventListener('click', () => modal.dismiss());
        modal.root.querySelector('[data-save]')?.addEventListener('click', () => {
          const inputText = (modal.root.querySelector('textarea') as HTMLTextAreaElement).value;
          const errEl = modal.root.querySelector('[data-err]') as HTMLElement;
          let parsedVal: unknown = inputText;
          if (typeof current !== 'string') {
            try {
              parsedVal = JSON.parse(inputText);
            } catch (e) {
              errEl.textContent = `Invalid JSON (${e instanceof Error ? e.message : String(e)})`;
              return;
            }
          }
          const { chatId } = ctx.getActiveChat();
          if (chatId) {
            send({
              type: 'dagger:edit_tracker',
              chatId,
              messageId,
              swipeKey,
              trackerFqn: fqn,
              value: parsedVal,
            });
          }
          modal.dismiss();
        });
        return;
      }

      const rerunBtn = target?.closest<HTMLElement>('[data-action="rerun"]');
      if (rerunBtn) {
        const { chatId } = ctx.getActiveChat();
        if (chatId) {
          send({
            type: 'dagger:rerun_trackers',
            chatId,
            messageId,
            swipeKey,
          });
        }
      }
    });
  };

  const syncAllFooters = () => {
    for (const [msgId, summary] of Object.entries(chatTrackers)) {
      if (!injectedFooters.has(msgId)) {
        renderFooterForMessage(msgId, summary);
      }
    }
  };

  // Re-sweep virtualized bubbles as the user scrolls so off-screen messages receive footers when mounted
  let rafScheduled = false;
  const scheduleFooterSweep = () => {
    if (rafScheduled || Object.keys(chatTrackers).length === 0) return;
    rafScheduled = true;
    requestAnimationFrame(() => {
      rafScheduled = false;
      syncAllFooters();
    });
  };
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    const observer = new MutationObserver(() => scheduleFooterSweep());
    observer.observe(document.body, { childList: true, subtree: true });
    cleanups.push(() => observer.disconnect());
  }

  // -------------------------------------------------------------------------
  // 3. Preset Editor Tab ("Dagger")
  // -------------------------------------------------------------------------
  const presetTab = ctx.ui.registerPresetEditorTab({
    id: 'dagger',
    title: 'Dagger',
  });
  cleanups.push(() => presetTab.destroy());

  presetTab.root.innerHTML = `<div class="dagger-panel">
    <div class="dagger-between">
      <label class="dagger-row">
        <input type="checkbox" id="dagger-enabled-toggle" />
        <strong>Enable Dagger DAG Pipeline on this preset</strong>
      </label>
      <div class="dagger-row">
        <button type="button" class="dagger-btn" id="dagger-import-btn">Import YAML/JSON</button>
        <button type="button" class="dagger-btn" id="dagger-export-btn">Export YAML</button>
        <button type="button" class="dagger-btn dagger-btn-primary" id="dagger-apply-btn">Validate & Apply</button>
      </div>
    </div>
    <textarea class="dagger-textarea" id="dagger-yaml-editor" spellcheck="false"></textarea>
    <div class="dagger-diag-list" id="dagger-diags"></div>
    <div>
      <strong>Slot → Connection Bindings (user-local, never exported with preset)</strong>
      <div class="dagger-slot-grid" id="dagger-slots-grid" style="margin-top:8px"></div>
    </div>
  </div>`;

  const enabledCheckbox = presetTab.root.querySelector('#dagger-enabled-toggle') as HTMLInputElement;
  const yamlEditor = presetTab.root.querySelector('#dagger-yaml-editor') as HTMLTextAreaElement;
  const diagsEl = presetTab.root.querySelector('#dagger-diags') as HTMLElement;
  const slotsGridEl = presetTab.root.querySelector('#dagger-slots-grid') as HTMLElement;

  let lastLoadedPresetId: string | null = null;
  let editorDirty = false;
  let declaredSlots: string[] = [];

  yamlEditor.addEventListener('input', () => {
    editorDirty = true;
  });

  const renderDiagnostics = (ok: boolean, diags: Diagnostic[]) => {
    if (diags.length === 0 && ok) {
      diagsEl.innerHTML = `<div class="dagger-diag-ok">✓ Valid Dagger schemaVersion 1 document</div>`;
      return;
    }
    diagsEl.innerHTML = diags
      .map(
        (d) =>
          `<div class="${d.severity === 'error' ? 'dagger-diag-err' : 'dagger-diag-warn'}">[${escapeHtml(d.code)}] ${escapeHtml(d.path)}: ${escapeHtml(d.message)}</div>`,
      )
      .join('');
  };

  const renderSlotBindings = () => {
    const slotNames = Array.from(new Set(['fast', 'structured', 'smart', ...declaredSlots]));
    slotsGridEl.innerHTML = '';
    for (const slot of slotNames) {
      const label = ctx.dom.createElement('label');
      label.textContent = slot;
      const select = ctx.dom.createElement('select', { class: 'dagger-select' });
      const optDefault = ctx.dom.createElement('option', { value: '' });
      optDefault.textContent = '(Inherit chat connection)';
      select.appendChild(optDefault);

      const currentConnId = slotBindings[slot]?.connectionId ?? '';
      for (const c of connections) {
        const opt = ctx.dom.createElement('option', { value: c.id });
        opt.textContent = `${c.name} (${c.provider} / ${c.model})`;
        if (c.id === currentConnId) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        const connId = select.value;
        send({
          type: 'dagger:set_slot_binding',
          slot,
          binding: connId ? { connectionId: connId } : null,
        });
      });
      slotsGridEl.appendChild(label);
      slotsGridEl.appendChild(select);
    }
  };

  const syncPresetEditorFromHost = () => {
    const extState = ctx.ui.presetEditor.extension.getState();
    if (!extState.open || !extState.presetId) return;
    // Never overwrite user's YAML comments/formatting when `setMetadata` echoes back on the same preset
    if (extState.presetId === lastLoadedPresetId) {
      if (editorDirty || document.activeElement === yamlEditor) return;
      return;
    }
    lastLoadedPresetId = extState.presetId;
    editorDirty = false;

    const meta = extState.metadata;
    if (isPlainObject(meta) && meta.schemaVersion === 1) {
      enabledCheckbox.checked = Boolean(meta.enabled);
      yamlEditor.value = serializePresetYaml(meta as unknown as DaggerPresetDocument);
      const val = validatePresetDocument(meta);
      declaredSlots = isPlainObject(meta.slots) ? Object.keys(meta.slots) : [];
      renderDiagnostics(val.ok, val.diagnostics);
    } else {
      enabledCheckbox.checked = false;
      yamlEditor.value = DEFAULT_STARTER_YAML;
      declaredSlots = ['fast'];
      diagsEl.innerHTML = `<div class="dagger-diag-warn">Preset has no Dagger config yet. Toggle Enable or click Validate & Apply to initialize.</div>`;
    }
    renderSlotBindings();
  };

  const validateAndApplyEditor = () => {
    const parsed = parsePresetText(yamlEditor.value);
    if (parsed.error || !isPlainObject(parsed.document)) {
      renderDiagnostics(false, [
        { severity: 'error', code: 'PARSE_ERROR', path: '$', message: parsed.error ?? 'Invalid YAML/JSON' },
      ]);
      return;
    }
    const nextDoc: Record<string, unknown> = { ...parsed.document, enabled: enabledCheckbox.checked };
    const val = validatePresetDocument(nextDoc);
    declaredSlots = isPlainObject(nextDoc.slots) ? Object.keys(nextDoc.slots) : [];
    renderDiagnostics(val.ok, val.diagnostics);
    renderSlotBindings();
    if (val.ok) {
      editorDirty = false;
      ctx.ui.presetEditor.extension.setMetadata(nextDoc, { immediate: true });
    }
  };

  enabledCheckbox.addEventListener('change', () => {
    const parsed = parsePresetText(yamlEditor.value);
    if (parsed.error || !isPlainObject(parsed.document)) {
      enabledCheckbox.checked = !enabledCheckbox.checked;
      renderDiagnostics(false, [
        {
          severity: 'error',
          code: 'PARSE_ERROR',
          path: '$',
          message: `Fix YAML/JSON errors before toggling enabled (${parsed.error ?? 'invalid document'})`,
        },
      ]);
      return;
    }
    const nextDoc: Record<string, unknown> = { ...parsed.document, enabled: enabledCheckbox.checked };
    yamlEditor.value = serializePresetYaml(nextDoc as unknown as DaggerPresetDocument);
    validateAndApplyEditor();
  });

  presetTab.root.querySelector('#dagger-apply-btn')?.addEventListener('click', validateAndApplyEditor);

  presetTab.root.querySelector('#dagger-import-btn')?.addEventListener('click', async () => {
    const files = await ctx.uploads.pickFile({
      accept: ['.yaml', '.yml', '.json'],
      multiple: false,
      maxSizeBytes: 2 * 1024 * 1024,
    });
    const f = files[0];
    if (!f) return;
    yamlEditor.value = new TextDecoder().decode(f.bytes);
    validateAndApplyEditor();
  });

  presetTab.root.querySelector('#dagger-export-btn')?.addEventListener('click', () => {
    const reqId = `exp-${Date.now()}`;
    pendingExports.set(reqId, (res) => {
      if (res.fileId) {
        ctx.files.download(res.fileId);
      } else if (res.error) {
        renderDiagnostics(false, [
          { severity: 'error', code: 'EXPORT_ERROR', path: '$', message: `Export failed: ${res.error}` },
        ]);
      }
    });
    send({
      type: 'dagger:stage_export',
      requestId: reqId,
      fileName: 'dagger-preset.yaml',
      content: yamlEditor.value,
    });
  });

  cleanups.push(ctx.ui.presetEditor.extension.onChange(syncPresetEditorFromHost));
  cleanups.push(presetTab.onActivate(syncPresetEditorFromHost));

  // -------------------------------------------------------------------------
  // 4. Trace Inspector Drawer Tab (free tier — no `ui_panels` needed)
  // -------------------------------------------------------------------------
  const traceTab = ctx.ui.registerDrawerTab({
    id: 'dagger_traces',
    title: 'Dagger Traces',
    shortName: 'Dagger',
    description: 'Inspect Dagger DAG turn derivations, timings, cache hits, and outputs',
    keywords: ['dagger', 'dag', 'trace', 'derivation', 'trackers'],
  });
  cleanups.push(() => traceTab.destroy());

  const renderTraces = () => {
    if (traces.length === 0) {
      traceTab.root.innerHTML = `<div class="dagger-panel">No Dagger turns recorded for this chat yet.</div>`;
      return;
    }
    traceTab.root.innerHTML = `<div class="dagger-panel">
      ${traces
        .map(
          (t) => `<div class="dagger-trace-card">
            <div class="dagger-between">
              <strong>${escapeHtml(t.startedAt)}</strong>
              <span>${t.durationMs}ms${t.isDryRun ? ' · dry-run' : ''}${t.barrierTimeout ? ' · ⚠ barrier timeout' : ''}</span>
            </div>
            ${t.cacheWarnings.map((w) => `<div class="dagger-diag-warn">${escapeHtml(w)}</div>`).join('')}
            ${t.nodes
              .map(
                (n) => `<div class="dagger-trace-node">
                  <div class="dagger-between">
                    <span>[P${n.phase}] <strong>${escapeHtml(n.nodeId)}</strong> (${escapeHtml(n.status)})</span>
                    <span>${n.durationMs}ms${n.model ? ` · ${escapeHtml(n.model)}` : ''}</span>
                  </div>
                  ${n.error ? `<div class="dagger-diag-err">${escapeHtml(n.error)}</div>` : ''}
                  ${n.outputs ? `<pre class="dagger-pre">${escapeHtml(JSON.stringify(n.outputs, null, 2))}</pre>` : ''}
                </div>`,
              )
              .join('')}
          </div>`,
        )
        .join('')}
    </div>`;
  };
  renderTraces();

  // -------------------------------------------------------------------------
  // 5. Backend Message & Host Event Subscriptions
  // -------------------------------------------------------------------------
  cleanups.push(
    ctx.onBackendMessage((raw) => {
      if (!isPlainObject(raw) || typeof raw.type !== 'string') return;
      const msg = raw as unknown as BackendToFrontendMessage;
      switch (msg.type) {
        case 'dagger:state': {
          const active = ctx.getActiveChat();
          if (msg.chatId && active.chatId && msg.chatId !== active.chatId) break;
          connections = msg.connections;
          slotBindings = msg.slotBindings;
          traces = msg.traces;
          chatTrackers = msg.chatTrackers;
          renderSlotBindings();
          renderTraces();
          for (const el of injectedFooters.values()) ctx.dom.uninject(el);
          injectedFooters.clear();
          syncAllFooters();
          break;
        }
        case 'dagger:slot_bindings':
          slotBindings = msg.slotBindings;
          renderSlotBindings();
          break;
        case 'dagger:phase_progress': {
          const active = ctx.getActiveChat();
          if (!active.chatId || active.chatId === msg.chatId) {
            setStatusBar(msg.state, msg.label);
          }
          break;
        }
        case 'dagger:trace_updated': {
          const active = ctx.getActiveChat();
          if (active.chatId === msg.chatId) {
            const idx = traces.findIndex((t) => t.id === msg.trace.id);
            if (idx !== -1) traces[idx] = msg.trace;
            else traces = [msg.trace, ...traces].slice(0, 10);
            renderTraces();
          }
          break;
        }
        case 'dagger:trackers_updated': {
          const active = ctx.getActiveChat();
          if (active.chatId === msg.chatId) {
            chatTrackers[msg.messageId] = msg.summary;
            renderFooterForMessage(msg.messageId, msg.summary);
          }
          break;
        }
        case 'dagger:export_ready': {
          const cb = pendingExports.get(msg.requestId);
          if (cb) {
            pendingExports.delete(msg.requestId);
            cb({ fileId: msg.fileId, error: msg.error });
          }
          break;
        }
      }
    }),
  );

  cleanups.push(
    ctx.events.on('CHAT_CHANGED', () => {
      for (const el of injectedFooters.values()) ctx.dom.uninject(el);
      injectedFooters.clear();
      chatTrackers = {};
      traces = [];
      renderTraces();
      setStatusBar('idle', '');
      const { chatId } = ctx.getActiveChat();
      if (chatId) send({ type: 'dagger:get_chat_state', chatId });
    }),
  );

  cleanups.push(
    ctx.events.on('MESSAGE_SWIPED', () => {
      const { chatId } = ctx.getActiveChat();
      if (chatId) send({ type: 'dagger:get_chat_state', chatId });
    }),
  );

  cleanups.push(
    ctx.events.on('MESSAGE_EDITED', () => {
      const { chatId } = ctx.getActiveChat();
      if (chatId) send({ type: 'dagger:get_chat_state', chatId });
    }),
  );

  const initialChat = ctx.getActiveChat();
  send({ type: 'dagger:init', chatId: initialChat.chatId });
  syncPresetEditorFromHost();

  return () => {
    for (const el of injectedFooters.values()) ctx.dom.uninject(el);
    injectedFooters.clear();
    statusBar.remove();
    for (const c of cleanups) {
      try {
        c();
      } catch {
        // ignore
      }
    }
  };
}
