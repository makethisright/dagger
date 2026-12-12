import {
  hashString,
  isPlainObject,
  type ExecutionPlan,
  type MessageDaggerMetadata,
  type SwipeTrackerSnapshot,
} from '@dagger/core/runtime';
import type { ChatGetMessageDTO } from 'lumiverse-spindle-types';

/**
 * Derive a stable, collision-free key for a swipe slot using Lumiverse's `swipe_dates[idx]`
 * (unix epoch seconds, spliced in lockstep with `swipes[]` on delete).
 * If multiple swipes share the same 1-second timestamp (e.g., imported chats or rapid re-swipes),
 * appends `#<ordinal>` among equal timestamps so distinct swipes never collide.
 */
export function getSwipeKey(msg: ChatGetMessageDTO, swipeIdx?: number): string {
  const idx = swipeIdx ?? msg.swipe_id ?? 0;
  const dates = (msg as unknown as { swipe_dates?: unknown[] }).swipe_dates;
  if (Array.isArray(dates) && idx >= 0 && idx < dates.length) {
    const ts = dates[idx];
    const base =
      typeof ts === 'number' && Number.isFinite(ts)
        ? String(ts)
        : typeof ts === 'string' && ts.trim() !== ''
          ? ts.trim()
          : undefined;
    if (base !== undefined) {
      let ordinal = 0;
      for (let i = 0; i < idx; i++) {
        const other = dates[i];
        const otherStr =
          typeof other === 'number' && Number.isFinite(other)
            ? String(other)
            : typeof other === 'string'
              ? other.trim()
              : undefined;
        if (otherStr === base) ordinal++;
      }
      return ordinal === 0 ? base : `${base}#${ordinal}`;
    }
  }
  return `idx:${idx}`;
}

/** Find the swipe array index matching a stored swipeKey (returns active swipe_id if not found). */
export function findSwipeIndexByKey(msg: ChatGetMessageDTO, swipeKey: string): number {
  const swipes = Array.isArray(msg.swipes) ? msg.swipes : [];
  const count = Math.max(swipes.length, 1);
  for (let i = 0; i < count; i++) {
    if (getSwipeKey(msg, i) === swipeKey) return i;
  }
  if (swipeKey.startsWith('idx:')) {
    const parsed = Number(swipeKey.slice(4));
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < count) return parsed;
  }
  return msg.swipe_id ?? 0;
}

export function getSwipeText(msg: ChatGetMessageDTO, swipeIdx?: number): string {
  const idx = swipeIdx ?? msg.swipe_id ?? 0;
  if (Array.isArray(msg.swipes) && idx >= 0 && idx < msg.swipes.length) {
    return msg.swipes[idx] ?? '';
  }
  return msg.content ?? '';
}

export function getDaggerMetadata(msg: ChatGetMessageDTO): MessageDaggerMetadata | undefined {
  const meta = msg.metadata;
  if (!isPlainObject(meta)) return undefined;
  const raw = meta.dagger;
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !isPlainObject(raw.bySwipeDate)) {
    return undefined;
  }
  return raw as unknown as MessageDaggerMetadata;
}

export function getSnapshotForSwipe(
  msg: ChatGetMessageDTO,
  swipeIdx?: number,
): { swipeKey: string; snapshot?: SwipeTrackerSnapshot } {
  const swipeKey = getSwipeKey(msg, swipeIdx);
  const dMeta = getDaggerMetadata(msg);
  return {
    swipeKey,
    snapshot: dMeta?.bySwipeDate?.[swipeKey],
  };
}

export function isMessageHidden(msg: ChatGetMessageDTO): boolean {
  return msg.hidden === true || (isPlainObject(msg.extra) && msg.extra.hidden === true);
}

export interface PrevResolutionResult {
  prevTrackers: Record<string, unknown>;
  parentRef?: { messageId: string; swipeKey: string };
  parentMessage?: ChatGetMessageDTO;
  parentContentHash: string;
}

/**
 * Walk backward strictly BEFORE `excludeTargetMessageId` (or from chat tail if absent),
 * skipping hidden messages and un-evaluated swipes, merging newest valid tracker values,
 * and falling back to each tracker's declared `initial` value.
 */
export function resolvePrevTrackers(
  messages: ChatGetMessageDTO[],
  plan: ExecutionPlan,
  options?: {
    excludeTargetMessageId?: string;
    anchorParentRef?: { messageId: string; swipeKey: string };
  },
): PrevResolutionResult {
  const sorted = [...messages].sort((a, b) => a.index_in_chat - b.index_in_chat);

  let endIdx = sorted.length - 1;
  if (options?.anchorParentRef) {
    const found = sorted.findIndex((m) => m.id === options.anchorParentRef!.messageId);
    if (found !== -1) endIdx = found;
  } else if (options?.excludeTargetMessageId) {
    const found = sorted.findIndex((m) => m.id === options.excludeTargetMessageId);
    if (found !== -1) endIdx = found - 1;
  }

  let parentMessage: ChatGetMessageDTO | undefined;
  let parentRef: { messageId: string; swipeKey: string } | undefined;

  const resolved: Record<string, unknown> = {};
  const remaining = new Set<string>(plan.activeTrackers);

  for (let i = endIdx; i >= 0; i--) {
    const msg = sorted[i]!;
    if (isMessageHidden(msg)) continue;

    const swipeKey =
      options?.anchorParentRef && msg.id === options.anchorParentRef.messageId
        ? options.anchorParentRef.swipeKey
        : getSwipeKey(msg);

    if (!parentMessage) {
      parentMessage = msg;
      parentRef = { messageId: msg.id, swipeKey };
    }

    const dMeta = getDaggerMetadata(msg);
    const snap = dMeta?.bySwipeDate?.[swipeKey];
    if (snap && (snap.status === 'settled' || snap.status === 'partial' || snap.status === 'manual')) {
      for (const fqn of Array.from(remaining)) {
        if (Object.prototype.hasOwnProperty.call(snap.values, fqn)) {
          resolved[fqn] = snap.values[fqn];
          remaining.delete(fqn);
        }
      }
      if (remaining.size === 0) break;
    }
  }

  // Fill any still-unset trackers with declared initials
  for (const fqn of remaining) {
    const tr = plan.trackers.get(fqn);
    if (tr) resolved[fqn] = tr.decl.initial;
  }

  const parentContentHash = parentMessage
    ? hashString(getSwipeText(parentMessage))
    : 'empty';

  return {
    prevTrackers: resolved,
    parentRef,
    parentMessage,
    parentContentHash,
  };
}

/**
 * Simple per-key promise mutex to serialize `spindle.chat.updateMessage` RMWs
 * so concurrent writes to the same `(chatId, messageId)` never clobber sibling keys.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.tails.set(key, chained);

    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }
}

export function mergeMessageDaggerSnapshot(
  existingMetadata: Record<string, unknown> | undefined,
  swipeKey: string,
  snapshot: SwipeTrackerSnapshot,
): Record<string, unknown> {
  const prevMeta = isPlainObject(existingMetadata) ? { ...existingMetadata } : {};
  const prevDagger =
    isPlainObject(prevMeta.dagger) &&
    prevMeta.dagger.schemaVersion === 1 &&
    isPlainObject(prevMeta.dagger.bySwipeDate)
      ? (prevMeta.dagger as unknown as MessageDaggerMetadata)
      : { schemaVersion: 1 as const, bySwipeDate: {} };

  const nextDagger: MessageDaggerMetadata = {
    schemaVersion: 1,
    bySwipeDate: {
      ...prevDagger.bySwipeDate,
      [swipeKey]: snapshot,
    },
  };
  return {
    ...prevMeta,
    dagger: nextDagger,
  };
}
