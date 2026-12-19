import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { TerminalWorkspace } from "../components/terminal/TerminalWorkspace";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";

export function SessionsPage({ visible }: { visible: boolean }) {
  const [searchParams] = useSearchParams();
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

  return <TerminalWorkspace launchHost={selectedHost} requestedTabId={tabId} visible={visible} />;
}
