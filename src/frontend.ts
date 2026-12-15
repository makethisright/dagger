import type { SpindleFrontendContext } from 'lumiverse-spindle-types';
import { parsePresetYaml } from './parse-yaml';
import type { DaggerPreset, SlotBinding, SwipeTrackerSnapshot } from './types';
import { validatePreset } from './validate';

const STYLES = `
.dagger-status-bar {
  display: none;
  padding: 6px 12px;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  background: var(--surface-2, rgba(30, 32, 40, 0.9));
  border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
  border-radius: 6px;
  margin: 4px 8px;
  color: var(--text-muted, #c9d1d9);
}
.dagger-status-bar.visible { display: flex; align-items: center; gap: 8px; }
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

  // 1. Live "Evaluating derivation..." status bar above chat composer
  const statusHost = ctx.ui.mount('chat_composer_above');
  const statusBar = ctx.dom.createElement('div', { class: 'dagger-status-bar' });
  statusHost.appendChild(statusBar);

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

  // 2. Preset Editor Tab ("Dagger")
  const tab = ctx.ui.registerPresetEditorTab({ id: 'dagger', title: 'Dagger' });
  tab.root.innerHTML = `
    <div class="dagger-editor">
      <div class="dagger-toolbar">
        <label class="dagger-toggle">
          <input type="checkbox" class="dagger-enabled" />
          <span>Enable Dagger DAG for this preset</span>
        </label>
        <button type="button" class="dagger-validate-btn">Validate &amp; Save</button>
      </div>
      <textarea class="dagger-yaml" placeholder="Paste Dagger YAML (schemaVersion: 1)..."></textarea>
      <div class="dagger-diag"></div>
      <div class="dagger-slots"></div>
    </div>
  `;

  const enabledCb = tab.root.querySelector('.dagger-enabled') as HTMLInputElement;
  const validateBtn = tab.root.querySelector('.dagger-validate-btn') as HTMLButtonElement;
  const yamlArea = tab.root.querySelector('.dagger-yaml') as HTMLTextAreaElement;
  const diagEl = tab.root.querySelector('.dagger-diag') as HTMLDivElement;
  const slotsEl = tab.root.querySelector('.dagger-slots') as HTMLDivElement;
  let slotRenderSeq = 0;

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
    const meta = ctx.ui.presetEditor.extension.getState().metadata as DaggerPreset | undefined;
    enabledCb.checked = Boolean(meta?.enabled);
    if (meta?.rawYaml && document.activeElement !== yamlArea) {
      yamlArea.value = meta.rawYaml;
    } else if (meta && !meta.rawYaml && document.activeElement !== yamlArea) {
      yamlArea.value = JSON.stringify(meta, null, 2);
    }
    void renderSlots(meta ?? null);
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
      void renderSlots(parsed);
    } catch (err) {
      diagEl.textContent = err instanceof Error ? err.message : String(err);
      diagEl.className = 'dagger-diag';
    }
  }

  enabledCb.addEventListener('change', () => validateAndSave(true));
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
        statusBar.classList.remove('visible');
        statusBar.textContent = '';
      } else {
        statusBar.textContent = `Evaluating derivation: ${msg.nodeId}...`;
        statusBar.classList.add('visible');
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
    for (const el of footers.values()) ctx.dom.uninject(el);
    footers.clear();
    statusBar.remove();
  };
}
