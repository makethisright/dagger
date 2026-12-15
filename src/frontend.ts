import type { SpindleFrontendContext } from 'lumiverse-spindle-types';
import { parsePresetYaml } from './parse-yaml';
import type { DaggerPreset, SlotBinding, SwipeTrackerSnapshot } from './types';
import { validatePreset } from './validate';

const STYLES = `
.dagger-status-bar {
  display: none;
  padding: 8px 12px;
  font-size: 11px;
  line-height: 1.45;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  background: var(--surface-2, rgba(24, 26, 34, 0.94));
  border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
  border-radius: 8px;
  margin: 4px 8px;
  color: var(--text-muted, #c9d1d9);
  max-height: 168px;
  overflow-y: auto;
}
.dagger-status-bar.visible { display: flex; flex-direction: column; gap: 2px; }
.dagger-deriv-header {
  font-weight: 600;
  opacity: 0.85;
  margin-bottom: 2px;
}
.dagger-deriv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  white-space: nowrap;
}
.dagger-deriv-row.skipped { opacity: 0.45; }
.dagger-deriv-row.done { opacity: 0.72; }
.dagger-deriv-row.running { color: #93c5fd; }
.dagger-deriv-row.error { color: #f87171; }
.dagger-deriv-status { font-size: 10px; opacity: 0.85; }
.dagger-tracker-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 12px;
}
.dagger-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(120, 140, 255, 0.14);
  border: 1px solid rgba(120, 140, 255, 0.3);
  color: inherit;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.dagger-rerun-btn {
  padding: 2px 6px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 12px;
}
.dagger-hint {
  font-size: 11px;
  opacity: 0.65;
  margin-left: auto;
}
.dagger-tab-hidden,
.dagger-blocks-hidden {
  display: none !important;
}
.dagger-toolbar-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 10px;
  margin: 4px 0;
  border-radius: 8px;
  background: rgba(99, 102, 241, 0.08);
  border: 1px solid rgba(129, 140, 248, 0.22);
  font-size: 12px;
}
.dagger-toolbar-note {
  font-size: 11px;
  opacity: 0.72;
}
.dagger-open-tab-btn {
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid rgba(129, 140, 248, 0.45);
  background: rgba(99, 102, 241, 0.2);
  color: inherit;
  font-size: 11px;
  cursor: pointer;
}
.dagger-open-tab-btn:hover {
  background: rgba(99, 102, 241, 0.35);
}
.dagger-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
}
.dagger-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.dagger-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}
.dagger-validate-btn {
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid rgba(129, 140, 248, 0.45);
  background: rgba(99, 102, 241, 0.22);
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.dagger-validate-btn:hover {
  background: rgba(99, 102, 241, 0.36);
  border-color: rgba(129, 140, 248, 0.7);
}
.dagger-editor textarea {
  width: 100%;
  min-height: 280px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  line-height: 1.45;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(0, 0, 0, 0.28);
  color: inherit;
  resize: vertical;
  box-sizing: border-box;
}
.dagger-diag { font-size: 12px; color: #f87171; white-space: pre-wrap; min-height: 16px; }
.dagger-diag.ok { color: #4ade80; }
.dagger-diag.dirty { color: #fbbf24; }
.dagger-slots {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.dagger-slots:empty { display: none; }
.dagger-slots-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  opacity: 0.65;
}
.dagger-slot-row {
  display: grid;
  grid-template-columns: minmax(140px, 1fr) minmax(180px, 240px);
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.08);
}
.dagger-slot-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dagger-slot-name {
  font-size: 12px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.dagger-slot-desc {
  font-size: 11px;
  opacity: 0.68;
  line-height: 1.3;
}
.dagger-slot-select {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: #181a20;
  color: #e5e7eb;
  font-size: 12px;
  outline: none;
}
.dagger-slot-select:focus {
  border-color: rgba(129, 140, 248, 0.75);
}
`;

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function setup(ctx: SpindleFrontendContext): () => void {
  const removeStyle = ctx.dom.addStyle(STYLES);
  const footers = new Map<string, Element>();
  const snapshots = new Map<string, { chatId: string; snapshot: SwipeTrackerSnapshot }>();
  let activeChatId: string | null = null;
  let slotBindings: Record<string, SlotBinding> = {};
  let hintShown = false;

  // 1. Live "Evaluating derivation..." indented tree above chat composer
  const statusHost = ctx.ui.mount('chat_composer_above');
  const statusBar = ctx.dom.createElement('div', { class: 'dagger-status-bar' });
  statusHost.appendChild(statusBar);

  interface DerivNode {
    nodeId: string;
    depth: number;
    status: string;
    parentId?: string;
  }
  const derivNodes = new Map<string, DerivNode>();
  let derivHeader = 'Evaluating derivation';

  function renderDerivTree() {
    if (derivNodes.size === 0) {
      statusBar.classList.remove('visible');
      statusBar.innerHTML = '';
      return;
    }
    // Order dependents (parents) before their dependencies (children), depth-first
    const childrenByParent = new Map<string, DerivNode[]>();
    const roots: DerivNode[] = [];
    for (const n of derivNodes.values()) {
      if (n.parentId && derivNodes.has(n.parentId)) {
        const list = childrenByParent.get(n.parentId) ?? [];
        list.push(n);
        childrenByParent.set(n.parentId, list);
      } else {
        roots.push(n);
      }
    }
    const ordered: DerivNode[] = [];
    const seen = new Set<string>();
    const walk = (node: DerivNode) => {
      if (seen.has(node.nodeId)) return;
      seen.add(node.nodeId);
      ordered.push(node);
      for (const child of childrenByParent.get(node.nodeId) ?? []) walk(child);
    };
    for (const r of roots) walk(r);
    for (const n of derivNodes.values()) walk(n);

    const icon: Record<string, string> = {
      waiting: '…',
      running: '●',
      done: '✓',
      skipped: '–',
      error: '✗',
    };
    const rowsHtml = ordered
      .map((n) => {
        const pad = n.depth * 14;
        const prefix = n.depth > 0 ? '└ ' : '';
        return `<div class="dagger-deriv-row ${esc(n.status)}" style="padding-left:${pad}px">
          <span>${prefix}${esc(n.nodeId)}</span>
          <span class="dagger-deriv-status">${icon[n.status] ?? ''} ${esc(n.status)}</span>
        </div>`;
      })
      .join('');

    statusBar.innerHTML = `<div class="dagger-deriv-header">${esc(derivHeader)}</div>${rowsHtml}`;
    statusBar.classList.add('visible');
  }

  function renderFooter(chatId: string, messageId: string, snapshot: SwipeTrackerSnapshot) {
    snapshots.set(messageId, { chatId, snapshot });
    const bubble = ctx.dom.findMessageElement(messageId);
    if (!bubble) return;

    const existing = footers.get(messageId);
    if (existing) {
      ctx.dom.uninject(existing);
      footers.delete(messageId);
    }

    const pills = Object.entries(snapshot.values ?? {})
      .map(([k, v]) => {
        const label = snapshot.labels?.[k] || k;
        return `<span class="dagger-pill">${esc(label)}: ${esc(String(v ?? ''))}</span>`;
      })
      .join('');

    const showHint = !hintShown;
    if (showHint) hintShown = true;
    const hintHtml = showHint
      ? `<span class="dagger-hint">Manual edits don't auto-refresh trackers — click ↻ to re-run</span>`
      : '';
    const errHtml = snapshot.error ? `<span class="dagger-diag">${esc(snapshot.error)}</span>` : '';

    const html = `<div class="dagger-tracker-footer" data-message-id="${esc(messageId)}">
      ${pills}
      <button type="button" class="dagger-rerun-btn" title="Re-run trackers for this message">↻</button>
      ${errHtml}
      ${hintHtml}
    </div>`;

    const injected = ctx.dom.inject(bubble, html, 'beforeend');
    const btn = injected.querySelector('.dagger-rerun-btn');
    btn?.addEventListener('click', () => {
      ctx.sendToBackend({ type: 'dagger:rerun_trackers', chatId, messageId });
    });
    footers.set(messageId, injected);
  }

  // 2. Preset Editor Toolbar ("Enable Dagger" on main tab) + Tab ("Dagger")
  const toolbarItem = ctx.ui.registerPresetEditorToolbarItem({
    id: 'dagger-toggle',
    ariaLabel: 'Enable Dagger DAG',
  });
  toolbarItem.root.innerHTML = `
    <div class="dagger-toolbar-item">
      <label class="dagger-toggle">
        <input type="checkbox" class="dagger-enabled" />
        <span>Enable Dagger</span>
      </label>
      <span class="dagger-toolbar-note" style="display:none;">Blocks replaced by Dagger DAG</span>
      <button type="button" class="dagger-open-tab-btn" style="display:none;">Edit DAG</button>
    </div>
  `;

  const enabledCb = toolbarItem.root.querySelector('.dagger-enabled') as HTMLInputElement;
  const toolbarNote = toolbarItem.root.querySelector('.dagger-toolbar-note') as HTMLSpanElement;
  const openTabBtn = toolbarItem.root.querySelector('.dagger-open-tab-btn') as HTMLButtonElement;

  const tab = ctx.ui.registerPresetEditorTab({ id: 'dagger', title: 'Dagger' });
  tab.root.innerHTML = `
    <div class="dagger-editor">
      <div class="dagger-toolbar">
        <span style="font-size:12px;opacity:0.75;">Dagger DAG Definition (YAML)</span>
        <button type="button" class="dagger-validate-btn">Validate &amp; Save</button>
      </div>
      <textarea class="dagger-yaml" placeholder="Paste Dagger YAML (schemaVersion: 1)..."></textarea>
      <div class="dagger-diag"></div>
      <div class="dagger-slots"></div>
    </div>
  `;

  const validateBtn = tab.root.querySelector('.dagger-validate-btn') as HTMLButtonElement;
  const yamlArea = tab.root.querySelector('.dagger-yaml') as HTMLTextAreaElement;
  const diagEl = tab.root.querySelector('.dagger-diag') as HTMLDivElement;
  const slotsEl = tab.root.querySelector('.dagger-slots') as HTMLDivElement;
  let slotRenderSeq = 0;

  function findPresetEditorContainer(): HTMLElement | null {
    let el: HTMLElement | null = toolbarItem.root.parentElement;
    while (el && el !== document.body) {
      if (el.querySelector('[role="tablist"]') || el.querySelector('[class*="blockList"]')) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  function syncPresetEditorChrome(enabled: boolean) {
    toolbarNote.style.display = enabled ? '' : 'none';
    openTabBtn.style.display = enabled ? '' : 'none';

    const container = findPresetEditorContainer();
    if (!container) return;

    // Selectively show/hide only the Dagger tab button while keeping the tablist mounted (no jump)
    const tabs = Array.from(container.querySelectorAll('[role="tablist"] [role="tab"]'));
    for (const t of tabs) {
      if ((t.textContent || '').trim() === 'Dagger') {
        t.classList.toggle('dagger-tab-hidden', !enabled);
      }
    }

    // Hide Loom block list and block action bar when Dagger replaces prompt assembly
    const blockList = container.querySelector('[class*="blockList"]');
    const actionBar = container.querySelector('[class*="actionBar"]');
    blockList?.classList.toggle('dagger-blocks-hidden', enabled);
    actionBar?.classList.toggle('dagger-blocks-hidden', enabled);
  }

  openTabBtn.addEventListener('click', () => tab.activate());

  async function renderSlots(preset: DaggerPreset | null) {
    const seq = ++slotRenderSeq;
    const slots = Object.entries(preset?.slots ?? {});
    if (slots.length === 0) {
      slotsEl.innerHTML = '';
      return;
    }

    let connections: Array<{ id: string; name: string }> = [];
    try {
      const list = await ctx.connections?.list({ kind: 'llm' });
      if (Array.isArray(list)) {
        connections = list.map((c: any) => ({ id: String(c.id), name: String(c.name || c.id) }));
      }
    } catch {
      // connections API optional
    }

    if (seq !== slotRenderSeq) return;
    slotsEl.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'dagger-slots-title';
    title.textContent = 'Slot Connections';
    slotsEl.appendChild(title);

    for (const [slotName, decl] of slots) {
      const row = document.createElement('div');
      row.className = 'dagger-slot-row';

      const info = document.createElement('div');
      info.className = 'dagger-slot-info';
      const nameEl = document.createElement('span');
      nameEl.className = 'dagger-slot-name';
      nameEl.textContent = slotName;
      info.appendChild(nameEl);
      if (decl.description) {
        const descEl = document.createElement('span');
        descEl.className = 'dagger-slot-desc';
        descEl.textContent = decl.description;
        info.appendChild(descEl);
      }

      const select = document.createElement('select');
      select.className = 'dagger-slot-select';
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = '(Active chat connection)';
      select.appendChild(defOpt);
      for (const c of connections) {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name;
        if (slotBindings[slotName]?.connectionId === c.id) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        if (select.value) {
          slotBindings[slotName] = { connectionId: select.value };
        } else {
          delete slotBindings[slotName];
        }
        ctx.sendToBackend({ type: 'dagger:set_slot_bindings', bindings: slotBindings });
      });

      row.append(info, select);
      slotsEl.appendChild(row);
    }
  }

  function syncEditorFromHost() {
    const state = ctx.ui.presetEditor.extension.getState();
    const meta = state.metadata as DaggerPreset | undefined;
    const enabled = Boolean(meta?.enabled);
    enabledCb.checked = enabled;
    if (meta?.rawYaml && document.activeElement !== yamlArea) {
      yamlArea.value = meta.rawYaml;
    } else if (meta && !meta.rawYaml && document.activeElement !== yamlArea) {
      yamlArea.value = JSON.stringify(meta, null, 2);
    } else if (!meta && document.activeElement !== yamlArea) {
      yamlArea.value = '';
    }
    syncPresetEditorChrome(enabled);
    requestAnimationFrame(() => syncPresetEditorChrome(enabled));
    void renderSlots(meta ?? null);
  }

  function handleToggleChange() {
    const enabled = enabledCb.checked;
    const current = (ctx.ui.presetEditor.extension.getState().metadata as Record<string, unknown> | undefined) ?? {};
    const text = yamlArea.value.trim();

    if (enabled && text) {
      validateAndSave(true);
      syncPresetEditorChrome(true);
      return;
    }

    const next = { ...current, enabled };
    ctx.ui.presetEditor.extension.setMetadata(next, { immediate: true });
    syncPresetEditorChrome(enabled);
    if (!enabled) {
      ctx.ui.presetEditor.extension.activateBuiltinTab('blocks');
    }
  }

  function validateAndSave(fromCheckbox: boolean) {
    const text = yamlArea.value.trim();
    if (!text) {
      diagEl.textContent = '';
      diagEl.className = 'dagger-diag';
      slotsEl.innerHTML = '';
      return;
    }
    try {
      const parsed = parsePresetYaml(text);
      if (fromCheckbox) {
        parsed.enabled = enabledCb.checked;
      } else if (typeof parsed.enabled === 'boolean') {
        enabledCb.checked = parsed.enabled;
      } else {
        parsed.enabled = enabledCb.checked;
      }
      parsed.rawYaml = text;
      const check = validatePreset(parsed);
      if (!check.ok) {
        diagEl.textContent = check.errors.join('\n');
        diagEl.className = 'dagger-diag';
        return;
      }
      diagEl.textContent = parsed.enabled ? 'Valid Dagger preset (saved & enabled)' : 'Valid Dagger preset (saved & disabled)';
      diagEl.className = 'dagger-diag ok';
      ctx.ui.presetEditor.extension.setMetadata(parsed as unknown as Record<string, unknown>, { immediate: true });
      syncPresetEditorChrome(Boolean(parsed.enabled));
      void renderSlots(parsed);
    } catch (err) {
      diagEl.textContent = err instanceof Error ? err.message : String(err);
      diagEl.className = 'dagger-diag';
    }
  }

  enabledCb.addEventListener('change', handleToggleChange);
  validateBtn.addEventListener('click', () => validateAndSave(false));
  yamlArea.addEventListener('input', () => {
    diagEl.textContent = 'Unsaved changes — click Validate & Save';
    diagEl.className = 'dagger-diag dirty';
  });
  yamlArea.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      validateAndSave(false);
    }
  });
  const offPresetChange = ctx.ui.presetEditor.extension.onChange(() => syncEditorFromHost());
  const offTabActivate = tab.onActivate(() => {
    ctx.sendToBackend({ type: 'dagger:get_slot_bindings' });
    syncEditorFromHost();
  });

  // 3. Backend messages & chat events
  const offBackend = ctx.onBackendMessage((raw) => {
    const msg = raw as Record<string, any>;
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'dagger:progress') {
      if (msg.done) {
        derivNodes.clear();
        derivHeader = 'Evaluating derivation';
        statusBar.classList.remove('visible');
        statusBar.innerHTML = '';
      } else if (msg.reset) {
        derivNodes.clear();
        derivHeader = 'Evaluating derivation…';
        statusBar.innerHTML = `<div class="dagger-deriv-header">${esc(derivHeader)}</div>`;
        statusBar.classList.add('visible');
      } else if (msg.phase1Done) {
        derivHeader = 'Derivation complete — streaming reply…';
        renderDerivTree();
      } else if (typeof msg.nodeId === 'string') {
        const prev = derivNodes.get(msg.nodeId);
        derivNodes.set(msg.nodeId, {
          nodeId: msg.nodeId,
          depth: typeof msg.depth === 'number' ? msg.depth : (prev?.depth ?? 0),
          status: typeof msg.status === 'string' ? msg.status : 'running',
          parentId: typeof msg.parentId === 'string' ? msg.parentId : prev?.parentId,
        });
        renderDerivTree();
      }
      return;
    }

    if (msg.type === 'dagger:trackers_updated' && msg.messageId && msg.snapshot) {
      renderFooter(msg.chatId, msg.messageId, msg.snapshot as SwipeTrackerSnapshot);
      return;
    }

    if (msg.type === 'dagger:chat_trackers' && Array.isArray(msg.items)) {
      for (const item of msg.items) {
        if (item.messageId && item.snapshot) {
          renderFooter(msg.chatId, item.messageId, item.snapshot as SwipeTrackerSnapshot);
        }
      }
      return;
    }

    if (msg.type === 'dagger:slot_bindings' && msg.bindings) {
      slotBindings = msg.bindings as Record<string, SlotBinding>;
      syncEditorFromHost();
    }
  });

  const offChat = ctx.events.on('CHAT_CHANGED', (payload) => {
    const p = payload as Record<string, any>;
    const chatId = p?.chatId || p?.id;
    if (typeof chatId === 'string' && chatId !== activeChatId) {
      activeChatId = chatId;
      hintShown = false;
      ctx.sendToBackend({ type: 'dagger:get_chat_trackers', chatId });
    }
  });

  const offSwipe = ctx.events.on('MESSAGE_SWIPED', () => {
    if (activeChatId) {
      ctx.sendToBackend({ type: 'dagger:get_chat_trackers', chatId: activeChatId });
    }
  });

  ctx.sendToBackend({ type: 'dagger:get_slot_bindings' });

  return () => {
    removeStyle();
    offPresetChange();
    offTabActivate();
    offBackend();
    offChat();
    offSwipe();
    tab.destroy();
    toolbarItem.destroy();
    syncPresetEditorChrome(false);
    for (const el of footers.values()) ctx.dom.uninject(el);
    footers.clear();
    statusBar.remove();
  };
}
