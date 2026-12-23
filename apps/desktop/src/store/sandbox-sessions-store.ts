import { create } from "zustand";
import { invokeTauriCommand, isTauriRuntime } from "../lib/backend-runtime";
import type { SandboxQueryStatus, SandboxSessionSummary, SandboxWaitingSession } from "../lib/backend-contract";

/** After this long without a new answer, details are shown as out of date. */
export const SANDBOX_DETAILS_FRESH_MS = 5 * 60_000;

interface SandboxSessionsState {
  /** Whether the launcher is on this Mac. Unknown until it has been checked. */
  installed: boolean;
  loading: boolean;
  /** The result of the last finished check. */
  status?: SandboxQueryStatus;
  opencodeVersion: string | null;
  /** From the last check that worked; kept, marked stale, if a later one fails. */
  sessions: SandboxSessionSummary[];
  checkedAt?: string;
  stale: boolean;
  /** Conversations waiting for the person, as last reported. */
  waiting: SandboxWaitingSession[];
  listOpen: boolean;
  setListOpen: (open: boolean) => void;
  detectInstalled: () => Promise<void>;
  refresh: () => Promise<void>;
  /** Keeps the last answer when a check fails. */
  checkWaiting: () => Promise<SandboxQueryStatus>;
  clearWaiting: () => void;
  reset: () => void;
}

const initialState = {
  installed: false,
  loading: false,
  status: undefined,
  opencodeVersion: null,
  sessions: [],
  checkedAt: undefined,
  stale: false,
  waiting: [],
  listOpen: false,
};

let inFlight: Promise<void> | undefined;
let staleTimer: ReturnType<typeof setTimeout> | undefined;

export const useSandboxSessionsStore = create<SandboxSessionsState>()((set) => ({
  ...initialState,

  setListOpen: (listOpen) => set({ listOpen }),
  clearWaiting: () => set({ waiting: [] }),
  checkWaiting: async () => {
    try {
      const reply = await invokeTauriCommand("terminal_workspace_sandbox_waiting");
      if (reply.status === "ok") set({ waiting: reply.waiting });
      return reply.status;
    } catch {
      return "unavailable";
    }
  },

  detectInstalled: async () => {
    if (!isTauriRuntime()) return;
    const installed = await invokeTauriCommand("terminal_workspace_sandbox_installed").catch(() => false);
    set({ installed: installed === true });
  },

  // A check starts a process and can take half a minute, so there is only
  // ever one at a time.
  refresh: () => {
    inFlight ??= (async () => {
      set({ loading: true });
      try {
        const reply = await invokeTauriCommand("terminal_workspace_sandbox_sessions");
        if (reply.status !== "ok") {
          set({ status: reply.status, stale: true });
          return;
        }
        clearTimeout(staleTimer);
        staleTimer = setTimeout(() => set({ stale: true }), SANDBOX_DETAILS_FRESH_MS);
        set({
          status: "ok",
          opencodeVersion: reply.opencodeVersion,
          sessions: reply.sessions,
          checkedAt: new Date().toISOString(),
          stale: false,
        });
      } catch {
        set({ status: "unavailable", stale: true });
      } finally {
        inFlight = undefined;
        set({ loading: false });
      }
    })();
    return inFlight;
  },

  reset: () => {
    clearTimeout(staleTimer);
    inFlight = undefined;
    set(initialState);
  },
}));
