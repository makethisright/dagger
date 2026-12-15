import type { DaggerPreset, MessageDaggerMetadata, SwipeTrackerSnapshot } from './types';
import { indexPreset } from './validate';

export interface MinimalChatMessage {
  id: string;
  is_user?: boolean;
  index_in_chat?: number;
  swipe_id?: number;
  swipe_dates?: number[];
  metadata?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

export function getSwipeDateKey(swipeDates: number[] | undefined, swipeIdx: number): string {
  if (!Array.isArray(swipeDates) || swipeIdx < 0 || swipeIdx >= swipeDates.length) {
    return `idx:${Math.max(0, swipeIdx)}`;
  }
  const ts = swipeDates[swipeIdx];
  if (typeof ts !== 'number' || !Number.isFinite(ts)) {
    return `idx:${swipeIdx}`;
  }
  let ordinal = 0;
  for (let i = 0; i < swipeIdx; i++) {
    if (swipeDates[i] === ts) ordinal++;
  }
  return ordinal === 0 ? String(ts) : `${ts}#${ordinal}`;
}

export function readDaggerMeta(msg: MinimalChatMessage | undefined): MessageDaggerMetadata | null {
  const fromMeta = msg?.metadata?.dagger as MessageDaggerMetadata | undefined;
  if (fromMeta && typeof fromMeta === 'object' && fromMeta.bySwipeDate) return fromMeta;
  const spindleMeta = msg?.extra?.spindle_metadata as Record<string, unknown> | undefined;
  const dagger = spindleMeta?.dagger as MessageDaggerMetadata | undefined;
  if (!dagger || typeof dagger !== 'object' || !dagger.bySwipeDate) return null;
  return dagger;
}

export function getActiveSwipeSnapshot(msg: MinimalChatMessage | undefined): SwipeTrackerSnapshot | null {
  const meta = readDaggerMeta(msg);
  if (!meta) return null;
  const idx = typeof msg?.swipe_id === 'number' ? msg.swipe_id : 0;
  const key = getSwipeDateKey(msg?.swipe_dates, idx);
  return meta.bySwipeDate[key] ?? null;
}

export function findPrevTrackerValues(
  messages: MinimalChatMessage[],
  preset: DaggerPreset,
  excludeMessageId?: string,
): Record<string, unknown> {
  const { trackers } = indexPreset(preset);
  const defaults: Record<string, unknown> = {};
  for (const [key, { tracker }] of trackers) {
    defaults[key] = tracker.initial;
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.is_user) continue;
    if (excludeMessageId && msg.id === excludeMessageId) continue;
    const snap = getActiveSwipeSnapshot(msg);
    if (snap && snap.values) {
      return { ...defaults, ...snap.values };
    }
  }
  return defaults;
}
