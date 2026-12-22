import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { describeStepTarget, ignoreHeldKey, isFollowUpClick } from "../../lib/runbook-step";
import { sandboxProtocol } from "../../lib/sandbox-targets";
import { useRunbooksStore } from "../../store/runbooks-store";
import { useSessionsStore } from "../../store/sessions-store";

export function SessionRunbookControls({ runbookId, onClose }: { runbookId: string; onClose: () => void }) {
  const runbook = useRunbooksStore((state) => state.runbooks.find((entry) => entry.id === runbookId));
  const runNextStep = useRunbooksStore((state) => state.runNextStep);
  const tab = useSessionsStore((state) => state.tabs.find((entry) => entry.id === state.activeTabId));
  const pane = useSessionsStore((state) => tab ? state.panes[tab.activePaneId] : undefined);
  const [status, setStatus] = useState("");
  const panelRef = useRef<HTMLElement>(null);

  // Returning to Sessions focuses the terminal. Take focus after that, on the
  // panel rather than the run button, so a held Enter cannot run a step.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => panelRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const step = runbook?.steps[runbook.nextStepIndex];
  const paneLabel = tab && pane ? describeStepTarget(tab, pane.id) : undefined;
  const blockedReason = pane && sandboxProtocol(pane.hostId)
    ? "Runbook steps cannot be sent to a Sandbox session. Select another session."
    : pane?.connectionState !== "connected"
      ? "Select a connected terminal pane to run this step."
      : undefined;

  const run = () => {
    const state = useSessionsStore.getState();
    const currentTab = state.tabs.find((entry) => entry.id === state.activeTabId);
    if (!runbook || !pane || currentTab?.id !== tab?.id || currentTab?.activePaneId !== pane.id ||
      state.panes[pane.id]?.connectionState !== "connected" ||
      useRunbooksStore.getState().runbooks.find((entry) => entry.id === runbookId) !== runbook) {
      setStatus("The session or next step changed. Check the target and try again.");
      return;
    }
    if (!runNextStep(runbookId)) {
      setStatus("No step was queued.");
      return;
    }
    setStatus(`Queued step ${runbook.nextStepIndex + 1} in ${paneLabel}.`);
    if (runbook.nextStepIndex + 1 >= runbook.steps.length) {
      // The run button goes away with the last step.
      panelRef.current?.focus();
    }
  };

  return (
    <section ref={panelRef} tabIndex={-1} aria-label="Runbook beside terminal" className="rounded-control border border-slate-700 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{runbook?.name ?? "Runbook unavailable"}</h2>
        <div className="flex gap-2">
          {runbook ? (
            <Link to={`/runbooks?${new URLSearchParams({ id: runbook.id })}`} className="tw-workspace-action">
              View all steps
            </Link>
          ) : null}
          <button type="button" onClick={onClose} className="tw-workspace-action">Close runbook</button>
        </div>
      </div>
      {runbook && step !== undefined ? (
        <div className="mt-2 flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs text-slate-400">
              Step {runbook.nextStepIndex + 1} of {runbook.steps.length}
              {paneLabel ? ` · ${paneLabel}` : ""}
            </p>
            <pre className="mt-1 max-h-20 overflow-auto whitespace-pre-wrap break-all text-xs">{step}</pre>
          </div>
          <button
            type="button"
            disabled={Boolean(blockedReason)}
            onKeyDown={ignoreHeldKey}
            onClick={(event) => {
              if (!isFollowUpClick(event)) run();
            }}
            className="tw-workspace-action"
          >
            Run next step
          </button>
          {blockedReason ? <p className="w-full text-xs text-slate-400">{blockedReason}</p> : null}
        </div>
      ) : runbook ? (
        <p className="mt-1 text-xs text-slate-400">
          {runbook.steps.length ? "All steps were queued. Check the terminal for results." : "This runbook has no steps."}
        </p>
      ) : null}
      <p role="status" className={status ? "mt-1 text-xs text-slate-400" : "sr-only"}>{status}</p>
    </section>
  );
}
