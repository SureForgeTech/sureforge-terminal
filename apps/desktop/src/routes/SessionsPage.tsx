import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { SessionRunbookControls } from "../components/terminal/SessionRunbookControls";
import { TerminalWorkspace } from "../components/terminal/TerminalWorkspace";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";

export function SessionsPage({ visible }: { visible: boolean }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedRunbookId = visible ? searchParams.get("runbook") : null;
  // The address only opens the panel. Every way of switching sessions rewrites
  // the address, so the open runbook is kept here until it is closed.
  const [seenRunbookId, setSeenRunbookId] = useState<string | null>(null);
  const [runbookId, setRunbookId] = useState<string | null>(null);
  // Counted so that asking for the runbook that is already open focuses it again.
  const [runbookOpens, setRunbookOpens] = useState(0);
  if (requestedRunbookId !== seenRunbookId) {
    setSeenRunbookId(requestedRunbookId);
    if (requestedRunbookId) {
      setRunbookId(requestedRunbookId);
      setRunbookOpens(runbookOpens + 1);
    }
  }
  const hostId = visible ? searchParams.get("hostId") : null;
  const tabId = visible ? searchParams.get("tabId") : null;
  const selectedHost = useHostsStore((state) =>
    state.hosts.find((host) => host.id === hostId)
  );
  const selectTab = useSessionsStore((state) => state.selectTab);
  useEffect(() => {
    if (tabId) {
      selectTab(tabId);
    }
  }, [selectTab, tabId]);

  return (
    <section className="flex h-full min-h-0 flex-col gap-2.5">
      {runbookId ? <SessionRunbookControls key={runbookOpens} runbookId={runbookId} onClose={() => {
        setRunbookId(null);
        setSearchParams((params) => {
          const next = new URLSearchParams(params);
          next.delete("runbook");
          return next;
        }, { replace: true });
      }} /> : null}
      <div className="min-h-0 flex-1">
        <TerminalWorkspace launchHost={selectedHost} requestedTabId={tabId} visible={visible} />
      </div>
    </section>
  );
}
