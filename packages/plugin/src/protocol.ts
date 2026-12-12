import type {
  Diagnostic,
  SlotBinding,
  SwipeTrackerSnapshot,
  TurnTrace,
} from '@dagger/core/runtime';

export interface ConnectionSummary {
  id: string;
  name: string;
  provider: string;
  model: string;
  isDefault: boolean;
}

export interface ChatMessageTrackersSummary {
  messageId: string;
  swipeKey: string;
  activeContentHash: string;
  snapshot: SwipeTrackerSnapshot;
  isStale: boolean;
}

export type FrontendToBackendMessage =
  | { type: 'dagger:init'; chatId: string | null }
  | { type: 'dagger:validate_text'; requestId: string; text: string }
  | { type: 'dagger:set_slot_binding'; slot: string; binding: SlotBinding | null }
  | { type: 'dagger:get_chat_state'; chatId: string }
  | {
      type: 'dagger:edit_tracker';
      chatId: string;
      messageId: string;
      swipeKey: string;
      trackerFqn: string;
      value: unknown;
    }
  | {
      type: 'dagger:rerun_trackers';
      chatId: string;
      messageId: string;
      swipeKey: string;
    }
  | {
      type: 'dagger:stage_export';
      requestId: string;
      fileName: string;
      content: string;
    };

export type BackendToFrontendMessage =
  | {
      type: 'dagger:state';
      chatId: string | null;
      connections: ConnectionSummary[];
      slotBindings: Record<string, SlotBinding>;
      traces: TurnTrace[];
      chatTrackers: Record<string, ChatMessageTrackersSummary>;
    }
  | {
      type: 'dagger:validation_result';
      requestId: string;
      ok: boolean;
      diagnostics: Diagnostic[];
      slots: string[];
      parsedDocument?: Record<string, unknown>;
    }
  | {
      type: 'dagger:slot_bindings';
      slotBindings: Record<string, SlotBinding>;
    }
  | {
      type: 'dagger:phase_progress';
      chatId: string;
      phase: 1 | 2;
      state: 'running' | 'idle' | 'warning' | 'error';
      label: string;
      nodeFqn?: string;
      completedCount?: number;
      totalEstimate?: number;
    }
  | {
      type: 'dagger:trace_updated';
      chatId: string;
      trace: TurnTrace;
    }
  | {
      type: 'dagger:trackers_updated';
      chatId: string;
      messageId: string;
      summary: ChatMessageTrackersSummary;
    }
  | {
      type: 'dagger:export_ready';
      requestId: string;
      fileId?: string;
      error?: string;
    };
