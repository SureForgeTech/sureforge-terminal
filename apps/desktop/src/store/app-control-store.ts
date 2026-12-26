// #765: state for the app-control confirmation gate and per-tab notices.
//
// This store holds only what the confirmation surface needs to render and
// the pending promise the gate is waiting on. It never parses URLs, resolves
// targets or decides whether an action may run; the gate inside the channel
// owns those decisions, and the only way past it is approving the exact
// request that is currently shown.
//
// Internal to app-control: only the gate may present a request or set a notice,
// and only the dialog may approve one. The capability test
// (tests/integration/app-control-capability.integration.test.ts) enforces it.

import { create } from "zustand";

export const APP_CONTROL_DIALOG_TIMEOUT_MS = 120_000;
export const APP_CONTROL_DIALOG_SPACING_MS = 10_000;

export type AppControlOutcome =
  | { status: "performed" }
  | { status: "cancelled" }
  | { status: "dropped" }
  | { status: "disabled" }
  | { status: "rejected" }
  | { status: "unknown-target" }
  | { status: "unknown-tab" }
  | { status: "failed" };

export type AppControlRequestKind = "open" | "focus" | "notice";

export interface AppControlDisplayField {
  label: string;
  /** Already escaped for display by the gate. */
  value: string;
}

export interface AppControlPendingRequest {
  id: string;
  kind: AppControlRequestKind;
  /** Fixed Terminal sentence describing what Allow does. */
  actionSentence: string;
  /** Local identity and decoded fields; values are escaped. */
  fields: AppControlDisplayField[];
  /** Escaped notice text, present for `notice` requests only. */
  noticeText?: string;
  /** Escaped raw request shown in a delimited monospace block. */
  rawDisplay: string;
  createdAt: number;
  run: () => Promise<AppControlOutcome> | AppControlOutcome;
  resolve: (outcome: AppControlOutcome) => void;
}

export interface AppControlNotice {
  /** Already escaped for display by the gate. */
  text: string;
  requestedAt: number;
}

interface AppControlState {
  pending: AppControlPendingRequest | null;
  droppedCount: number;
  lastDialogAt: number;
  notices: Record<string, AppControlNotice>;
  presentRequest: (request: AppControlPendingRequest) => void;
  approvePendingRequest: () => void;
  cancelPendingRequest: () => void;
  noteDroppedRequest: () => void;
  setNotice: (tabId: string, text: string) => void;
  dismissNotice: (tabId: string) => void;
  reset: () => void;
}

let pendingTimer: ReturnType<typeof setTimeout> | null = null;

function clearPendingTimer() {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
}

const initialState = {
  pending: null as AppControlPendingRequest | null,
  droppedCount: 0,
  lastDialogAt: 0,
  notices: {} as Record<string, AppControlNotice>,
};

export const useAppControlStore = create<AppControlState>()((set, get) => ({
  ...initialState,

  presentRequest: (request) => {
    clearPendingTimer();
    set({
      pending: request,
      droppedCount: 0,
      lastDialogAt: Date.now(),
    });
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      get().cancelPendingRequest();
    }, APP_CONTROL_DIALOG_TIMEOUT_MS);
  },

  approvePendingRequest: () => {
    const pending = get().pending;
    if (!pending) {
      return;
    }
    // Clear the pending state before running so a re-entrant request cannot
    // approve the same prompt twice and the dialog cannot change in place.
    clearPendingTimer();
    set({ pending: null });
    void Promise.resolve()
      .then(() => pending.run())
      .catch(() => ({ status: "failed" as const }))
      .then((outcome) => pending.resolve(outcome));
  },

  cancelPendingRequest: () => {
    const pending = get().pending;
    if (!pending) {
      return;
    }
    clearPendingTimer();
    set({ pending: null });
    pending.resolve({ status: "cancelled" });
  },

  noteDroppedRequest: () => set((state) => ({ droppedCount: state.droppedCount + 1 })),

  setNotice: (tabId, text) =>
    set((state) => ({
      notices: {
        ...state.notices,
        [tabId]: { text, requestedAt: Date.now() },
      },
    })),

  dismissNotice: (tabId) =>
    set((state) => {
      if (!(tabId in state.notices)) {
        return state;
      }
      const notices = { ...state.notices };
      delete notices[tabId];
      return { notices };
    }),

  reset: () => {
    clearPendingTimer();
    set({ ...initialState, notices: {} });
  },
}));

/** Cancel a pending prompt without waiting for the UI; used by tests too. */
export function resetAppControlStoreForTests(): void {
  useAppControlStore.getState().reset();
}
