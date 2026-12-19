import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { SessionRunbookControls } from "../components/terminal/SessionRunbookControls";
import { TerminalWorkspace } from "../components/terminal/TerminalWorkspace";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";

export function SessionsPage({ visible }: { visible: boolean }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const runbookId = visible ? searchParams.get("runbook") : null;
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
      {runbookId ? <SessionRunbookControls runbookId={runbookId} onClose={() => {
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
