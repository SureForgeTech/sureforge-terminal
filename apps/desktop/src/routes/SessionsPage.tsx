import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { TerminalWorkspace } from "../components/terminal/TerminalWorkspace";
import { SessionRunbookControls } from "../components/terminal/SessionRunbookControls";
import { formatHostProtocol } from "../types/host";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";

export function SessionsPage({ visible }: { visible: boolean }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [historyQuery, setHistoryQuery] = useState("");
  const hostId = visible ? searchParams.get("hostId") : null;
  const tabId = visible ? searchParams.get("tabId") : null;
  const runbookId = visible ? searchParams.get("runbook") : null;
  const hosts = useHostsStore((state) => state.hosts);
  const selectedHost = useHostsStore((state) =>
    state.hosts.find((host) => host.id === hostId)
  );
  const selectTab = useSessionsStore((state) => state.selectTab);
  const commandHistory = useSessionsStore((state) => state.commandHistory);
  const clearCommandHistory = useSessionsStore((state) => state.clearCommandHistory);
  const queueCommandForHosts = useSessionsStore((state) => state.queueCommandForHosts);
  const hostMap = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const filteredHistory = useMemo(() => {
    const normalizedQuery = historyQuery.trim().toLowerCase();
    return commandHistory
      .filter((entry) => {
        if (!normalizedQuery) {
          return true;
        }

        const host = hostMap.get(entry.hostId);
        return [
          entry.command,
          entry.outputPreview ?? "",
          host?.label ?? "",
          host?.hostname ?? "",
          host ? formatHostProtocol(host.protocol) : "",
          entry.transport,
        ]
          .join(" ")
          .toLowerCase()
          .includes(normalizedQuery);
      })
      .slice(0, 8);
  }, [commandHistory, historyQuery, hostMap]);

  useEffect(() => {
    if (tabId) {
      selectTab(tabId);
    }
  }, [selectTab, tabId]);

  return (
    <section className="flex h-full min-h-0 flex-col gap-2.5">
      <details className="tw-command-history">
        <summary>Command history</summary>
        <div className="tw-command-history-content">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">
              {filteredHistory.length} shown{filteredHistory.length !== commandHistory.length
                ? ` of ${commandHistory.length}`
                : ""}
            </span>
            <input
              type="search"
              aria-label="Search command history"
              value={historyQuery}
              onChange={(event) => setHistoryQuery(event.target.value)}
              placeholder="Search host, protocol, or command"
              className="min-w-0 flex-1 rounded-control border border-slate-700 bg-slate-900/80 px-2 py-1.5 text-callout text-slate-100"
            />
            <button
              type="button"
              aria-label="Clear saved command history"
              onClick={() => clearCommandHistory()}
              disabled={commandHistory.length === 0}
              className="tw-workspace-action"
            >
              Clear
            </button>
          </div>
          <div className="mt-2">
            {filteredHistory.length ? (
              filteredHistory.map((entry) => {
                const historyHost = hostMap.get(entry.hostId);

                return (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-start justify-between gap-3 border-t border-slate-700/70 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span>{historyHost?.label ?? "Unknown host"}</span>
                        <span>•</span>
                        <span>{historyHost ? formatHostProtocol(historyHost.protocol) : entry.transport}</span>
                        <span>•</span>
                        <span>
                          {new Date(entry.createdAt).toLocaleString([], {
                            month: "short",
                            day: "numeric",
                            hour: "numeric",
                            minute: "2-digit",
                          })}
                        </span>
                      </div>
                      <p
                        title={entry.command}
                        className="mt-1 truncate font-mono text-sm text-slate-100"
                      >
                        {entry.command}
                      </p>
                      {entry.outputPreview ? (
                        <p
                          title={entry.outputPreview}
                          className="mt-2 line-clamp-3 whitespace-pre-wrap rounded-control border border-slate-800/80 bg-slate-900/70 px-3 py-2 font-mono text-xs text-slate-300"
                        >
                          {entry.outputPreview}
                        </p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      disabled={!historyHost}
                      aria-label={
                        historyHost
                          ? `Run saved command again on ${historyHost.label}`
                          : "Run saved command again"
                      }
                      onClick={() => {
                        if (historyHost) {
                          queueCommandForHosts([historyHost], entry.command, "Replay history command");
                        }
                      }}
                      className="tw-workspace-action"
                    >
                      Run again
                    </button>
                  </div>
                );
              })
            ) : (
              <div className="py-2 text-callout text-slate-400">
                {commandHistory.length
                  ? "No saved commands matched this search."
                  : "No saved commands yet."}
              </div>
            )}
          </div>
        </div>
      </details>
      {runbookId ? (
        <SessionRunbookControls runbookId={runbookId} onClose={() => {
          setSearchParams((params) => {
            const next = new URLSearchParams(params);
            next.delete("runbook");
            return next;
          }, { replace: true });
        }} />
      ) : null}
      <div className="min-h-0 flex-1">
        <TerminalWorkspace launchHost={selectedHost} requestedTabId={tabId} visible={visible} />
      </div>
    </section>
  );
}
