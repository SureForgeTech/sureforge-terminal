import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Modal } from "../components/common/Modal";
import { SearchInput } from "../components/common/SearchInput";
import { SnippetEditor } from "../components/snippets/SnippetEditor";
import { SnippetList } from "../components/snippets/SnippetList";
import { dispatchCommandToActivePane } from "../lib/active-pane-dispatch";
import { executeSnippetOnHosts, type SnippetExecutionResult } from "../lib/api";
import { formatSnippetExecutionFailure } from "../lib/backend-failure-messages";
import { buildBackendConnection, resolveConnectionUsername } from "../lib/connections";
import { ensureRuntimeSecrets } from "../lib/runtime-secrets";
import { pushUndoToast } from "../lib/undo-toast";
import { formatHostAddress } from "../lib/utils";
import { useHostsStore } from "../store/hosts-store";
import { useKnownHostsStore } from "../store/known-hosts-store";
import { useRunbooksStore } from "../store/runbooks-store";
import { useSessionsStore } from "../store/sessions-store";
import { useSnippetsStore } from "../store/snippets-store";
import type { HostRecord } from "../types/host";
import { emptySnippetFormValues, type SnippetRecord } from "../types/snippet";
import { errorMessageFromUnknown } from "../lib/error-message";

type BroadcastRequest = {
  snippet: SnippetRecord;
  targets: { host: HostRecord; username: string }[];
};

export function SnippetsPage() {
  const navigate = useNavigate();
  const hosts = useHostsStore((state) => state.hosts);
  const markConnected = useHostsStore((state) => state.markConnected);
  const setSnippetCounts = useHostsStore((state) => state.setSnippetCounts);
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const activeTabId = useSessionsStore((state) => state.activeTabId);
  const tabs = useSessionsStore((state) => state.tabs);
  const panes = useSessionsStore((state) => state.panes);
  const snippets = useSnippetsStore((state) => state.snippets);
  const createSnippet = useSnippetsStore((state) => state.createSnippet);
  const updateSnippet = useSnippetsStore((state) => state.updateSnippet);
  const deleteSnippet = useSnippetsStore((state) => state.deleteSnippet);
  const duplicateSnippet = useSnippetsStore((state) => state.duplicateSnippet);
  const markSnippetRun = useSnippetsStore((state) => state.markSnippetRun);
  const createRunbookFromCommand = useRunbooksStore((state) => state.createRunbookFromCommand);
  const [query, setQuery] = useState("");
  const [selectedSnippetId, setSelectedSnippetId] = useState<string>();
  const [editorTarget, setEditorTarget] = useState<SnippetRecord | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [selectedHostIdsOverride, setSelectedHostIdsOverride] = useState<string[] | null>(null);
  const [broadcastReview, setBroadcastReview] = useState<BroadcastRequest | null>(null);
  const [broadcastBusy, setBroadcastBusy] = useState(false);
  const [broadcastResults, setBroadcastResults] = useState<SnippetExecutionResult[]>([]);
  const [broadcastError, setBroadcastError] = useState<string>();

  const hostsById = useMemo(
    () => Object.fromEntries(hosts.map((host) => [host.id, host])),
    [hosts]
  );
  const snippetHosts = useMemo(() => hosts.filter((host) => host.protocol === "ssh"), [hosts]);
  // #454: the same rule the shared dispatch helper uses — the active tab is
  // the one `activeTabId` names, so the run action is only offered when the
  // command really can be queued into that pane.
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const activePane = activeTab ? panes[activeTab.activePaneId] : undefined;
  const sameTitleTabs = activeTab ? tabs.filter((tab) => tab.title === activeTab.title) : [];
  const activeTabLabel = activeTab && sameTitleTabs.length > 1
    ? `${activeTab.title} · tab ${tabs.indexOf(activeTab) + 1}`
    : activeTab?.title;

  const filteredSnippets = useMemo(() => {
    const trimmedQuery = query.trim().toLowerCase();
    if (!trimmedQuery) {
      return snippets;
    }

    return snippets.filter((snippet) =>
      [snippet.title, snippet.description, snippet.command, snippet.tags.join(" ")]
        .join(" ")
        .toLowerCase()
        .includes(trimmedQuery)
    );
  }, [query, snippets]);

  const selectedSnippet =
    filteredSnippets.find((snippet) => snippet.id === selectedSnippetId) ??
    snippets.find((snippet) => snippet.id === selectedSnippetId) ??
    filteredSnippets[0] ??
    snippets[0];
  const selectedHostIds = selectedHostIdsOverride ?? selectedSnippet?.targetHostIds ?? [];
  const targetHosts = snippetHosts.filter((host) => selectedHostIds.includes(host.id));
  const activeDestination = activeTab && activePane
    ? activeTab.paneIds.length > 1
      ? `${activeTabLabel} · pane ${activeTab.paneIds.indexOf(activePane.id) + 1}`
      : activeTabLabel
    : undefined;

  // UX-13: undoable delete. Deleting is immediate; an Undo toast offers a
  // 5-second window before the record's removal becomes permanent.
  const requestDeleteSnippet = (snippetId: string) => {
    const snippet = snippets.find((entry) => entry.id === snippetId);
    if (!snippet) {
      return;
    }

    deleteSnippet(snippetId);
    if (selectedSnippet?.id === snippetId) {
      setSelectedSnippetId(undefined);
    }
    setSelectedHostIdsOverride(null);
    pushUndoToast("snippets", `Deleted snippet "${snippet.title}"`, () => {
      // Bound to this snippet's id: a no-op if a newer delete replaced this one.
      useSnippetsStore.getState().restoreDeletedSnippet(snippetId);
    });
  };

  useEffect(() => {
    const counts = snippets.reduce<Record<string, number>>((result, snippet) => {
      snippet.targetHostIds.forEach((hostId) => {
        result[hostId] = (result[hostId] ?? 0) + 1;
      });
      return result;
    }, {});

    setSnippetCounts(counts);
  }, [setSnippetCounts, snippets]);
  const runInActivePane = () => {
    const workspace = useSessionsStore.getState();
    const currentTab = workspace.tabs.find((tab) => tab.id === workspace.activeTabId);
    if (!selectedSnippet || !activePane || currentTab?.id !== activeTabId || currentTab?.activePaneId !== activePane.id) {
      return;
    }

    // #454: the shared helper owns "which pane is active", so the palette,
    // the snippets page and the runbooks page all queue into the same pane.
    if (!dispatchCommandToActivePane(selectedSnippet.command, selectedSnippet.title)) return;
    markSnippetRun(selectedSnippet.id);
    navigate(activeTabId ? `/sessions?tabId=${activeTabId}` : "/sessions");
  };

  // #454: turn a saved command into a runbook so it can be run one step at a
  // time, then jump to the new runbook.
  const createRunbookFromSelectedCommand = () => {
    if (!selectedSnippet) {
      return;
    }

    const runbookId = createRunbookFromCommand(selectedSnippet.id);

    if (!runbookId) {
      return;
    }

    navigate(`/runbooks?id=${runbookId}`);
  };

  const broadcastToHosts = async ({ snippet, targets }: BroadcastRequest) => {
    const currentHosts = useHostsStore.getState().hosts;
    if (targets.some(({ host }) => !currentHosts.includes(host))) {
      setBroadcastError("A target changed. Check the selected hosts and try again.");
      return;
    }

    setBroadcastBusy(true);
    setBroadcastError(undefined);

    try {
      const preparedTargets = [];

      for (const { host, username } of targets) {
        const readyForConnection = await ensureRuntimeSecrets(host, "Run snippet");
        if (!readyForConnection) {
          setBroadcastError(`Credentials not provided for host "${host.label}".`);
          return;
        }

        const connection = buildBackendConnection(host, knownHosts);
        if (connection.username !== username || !useHostsStore.getState().hosts.includes(host)) {
          setBroadcastError("A target changed. Check the selected hosts and try again.");
          return;
        }
        preparedTargets.push({
          id: host.id,
          label: host.label,
          host: connection,
        });
      }

      const result = await executeSnippetOnHosts(
        snippet.command,
        preparedTargets
      );

      const succeeded = new Set(
        result.results.filter((entry) => entry.ok).map((entry) => entry.targetId)
      );
      targets.forEach(({ host }) => {
        if (succeeded.has(host.id)) {
          markConnected(host.id);
        }
      });
      setBroadcastResults(result.results);
      markSnippetRun(snippet.id);
    } catch (error) {
      setBroadcastError(errorMessageFromUnknown(error));
    } finally {
      setBroadcastBusy(false);
    }
  };

  const reviewBroadcast = (snippet: SnippetRecord) => {
    const request = {
      snippet,
      targets: targetHosts.map((host) => ({ host, username: resolveConnectionUsername(host) })),
    };
    if (targetHosts.length > 1) setBroadcastReview(request);
    else if (targetHosts.length === 1) void broadcastToHosts(request);
  };

  return (
    <>
      <section className="flex h-full min-h-0 flex-col gap-3">
        <div className="rounded-[22px] border border-slate-800/80 bg-slate-950/45 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-slate-400">
              {filteredSnippets.length} snippets • run in the active pane or broadcast across saved
              hosts
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  setEditorTarget(null);
                  setEditorOpen(true);
                }}
                className="rounded-lg bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300"
              >
                New snippet
              </button>
              <button
                type="button"
                disabled={!selectedSnippet}
                onClick={() => {
                  if (!selectedSnippet) {
                    return;
                  }

                  const snippetId = duplicateSnippet(selectedSnippet.id);
                  setSelectedSnippetId(snippetId);
                }}
                className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-200 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                Duplicate
              </button>
            </div>
            <div className="w-full">
              <SearchInput
                value={query}
                onChange={setQuery}
                placeholder="Search snippets, tags, descriptions, or commands"
              />
            </div>
          </div>
        </div>

        <div className="min-h-0 flex-1">
          <SnippetList
            snippets={filteredSnippets}
            hostsById={hostsById}
            selectedSnippetId={selectedSnippet?.id}
            onSelect={(snippetId) => {
              setSelectedSnippetId(snippetId);
              setSelectedHostIdsOverride(null);
            }}
            onEdit={(snippetId) => {
              const snippet = snippets.find((entry) => entry.id === snippetId);
              if (!snippet) {
                return;
              }

              setSelectedSnippetId(snippetId);
              setSelectedHostIdsOverride(null);
              setEditorTarget(snippet);
              setEditorOpen(true);
            }}
            onDuplicate={(snippetId) => {
              setSelectedHostIdsOverride(null);
              setSelectedSnippetId(duplicateSnippet(snippetId));
            }}
            onDelete={requestDeleteSnippet}
            renderExpandedContent={(snippet) => (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-slate-500">
                      Snippet details
                    </p>
                    <h3 className="mt-1.5 text-lg font-semibold text-slate-50">{snippet.title}</h3>
                    <p className="mt-1 text-sm text-slate-400">{snippet.description}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditorTarget(snippet);
                        setEditorOpen(true);
                      }}
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-200 transition hover:border-slate-500 hover:text-white"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={!selectedSnippet}
                      onClick={createRunbookFromSelectedCommand}
                      className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-200 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Create runbook from command
                    </button>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                  {snippet.tags.map((tag) => (
                    <span
                      key={tag}
                      className="rounded-full border border-slate-700 bg-slate-900/70 px-2.5 py-1 text-[11px] text-slate-300"
                    >
                      {tag}
                    </span>
                  ))}
                </div>

                <div
                  className={`mt-3 grid gap-3 ${
                    broadcastResults.length ? "xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" : ""
                  }`}
                >
                  <div className="space-y-3">
                    <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3">
                      <p className="text-[10px] uppercase tracking-[0.16em] text-slate-500">
                        Command
                      </p>
                      <pre className="mt-2 whitespace-pre-wrap break-words rounded-[14px] bg-slate-950/80 p-3 text-xs leading-5 text-emerald-200">
                        <code>{snippet.command}</code>
                      </pre>
                    </div>

                    <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] uppercase tracking-[0.16em] text-slate-500">
                          Targets
                        </p>
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedHostIdsOverride(snippet.targetHostIds)}
                            className="rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-slate-500 hover:text-white"
                          >
                            Defaults
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedHostIdsOverride(
                                targetHosts.length === snippetHosts.length
                                  ? []
                                  : snippetHosts.map((host) => host.id)
                              )
                            }
                            className="rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-slate-500 hover:text-white"
                          >
                            {targetHosts.length === snippetHosts.length ? "Clear all" : "Select all"}
                          </button>
                        </div>
                      </div>

                      <div className="mt-2 grid gap-2 md:grid-cols-2">
                        {snippetHosts.map((host) => {
                          const selected = selectedHostIds.includes(host.id);

                          return (
                            <label
                              key={host.id}
                              className={`flex items-start gap-3 rounded-[14px] border px-3 py-2 text-sm transition ${
                                selected
                                  ? "border-emerald-400/40 bg-emerald-400/10"
                                  : "border-slate-800 bg-slate-950/70"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={selected}
                                onChange={() =>
                                  setSelectedHostIdsOverride((current) => {
                                    const resolvedCurrent = current ?? snippet.targetHostIds;

                                    return selected
                                      ? resolvedCurrent.filter((entry) => entry !== host.id)
                                      : [...resolvedCurrent, host.id];
                                  })
                                }
                                className="mt-1"
                              />
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-slate-100">
                                  {host.label}
                                </span>
                                <span className="mt-0.5 block truncate text-[11px] text-slate-500">
                                  {formatHostAddress({ ...host, username: resolveConnectionUsername(host) })}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={!activeDestination}
                      onClick={runInActivePane}
                      className="tw-workspace-action"
                    >
                      {activeDestination ? `Run in ${activeDestination}` : "Run in a terminal session"}
                    </button>
                    <button
                      type="button"
                      disabled={broadcastBusy || targetHosts.length === 0}
                      onClick={() => reviewBroadcast(snippet)}
                      className="tw-workspace-action"
                    >
                      {broadcastBusy ? "Broadcasting…" : `Broadcast to ${targetHosts.length} ${targetHosts.length === 1 ? "host" : "hosts"}`}
                    </button>
                  </div>

                  {broadcastError ? (
                    <div
                      role="alert"
                      className="rounded-[14px] border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-100"
                    >
                      {broadcastError}
                    </div>
                  ) : null}

                  {broadcastResults.length ? (
                    <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3">
                      <p className="text-[10px] uppercase tracking-[0.16em] text-slate-500">
                        Last broadcast
                      </p>
                      <div className="mt-2 space-y-1.5">
                        {broadcastResults.map((result) => (
                          <div
                            key={`${result.targetId}-${result.exitCode ?? "error"}`}
                            className={`rounded-[14px] border px-3 py-2 ${
                              result.ok
                                ? "border-emerald-400/40 bg-emerald-400/10"
                                : "border-rose-500/40 bg-rose-500/10"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-3">
                              <p className="truncate text-sm font-medium text-slate-100">
                                {result.label}
                              </p>
                              <span className="text-[11px] text-slate-400">
                                {result.ok ? "ok" : `exit ${result.exitCode ?? "?"}`}
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] leading-5 text-slate-400">
                              {(
                                result.stdout ||
                                result.stderr ||
                                formatSnippetExecutionFailure(result) ||
                                "No output"
                              ).trim().slice(0, 160) || "No output"}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            )}
          />
        </div>
      </section>

      <Modal
        open={broadcastReview !== null}
        title="Review broadcast"
        description="This command will run on each host listed below."
        onClose={() => setBroadcastReview(null)}
        footer={broadcastReview && (
          <div className="flex justify-end gap-2">
            <button type="button" autoFocus className="tw-workspace-action" onClick={() => setBroadcastReview(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="tw-workspace-action"
              onClick={() => {
                setBroadcastReview(null);
                void broadcastToHosts(broadcastReview);
              }}
            >
              Run on {broadcastReview.targets.length} hosts
            </button>
          </div>
        )}
      >
        {broadcastReview && (
          <>
            <pre className="whitespace-pre-wrap break-words rounded-control bg-slate-950 p-3 text-sm">{broadcastReview.snippet.command}</pre>
            <ul className="mt-3 space-y-1" aria-label="Broadcast targets">
              {broadcastReview.targets.map(({ host, username }) => (
                <li key={host.id}>{host.label} <span className="text-slate-400">· {formatHostAddress({ ...host, username })}</span></li>
              ))}
            </ul>
          </>
        )}
      </Modal>

      <SnippetEditor
        key={editorTarget?.id ?? (editorOpen ? "new" : "closed")}
        open={editorOpen}
        snippet={editorTarget ?? undefined}
        hosts={hosts}
        onClose={() => {
          setEditorOpen(false);
          setEditorTarget(null);
        }}
        onSave={(values) => {
          const snippetId = editorTarget
            ? updateSnippet(editorTarget.id, values)
            : createSnippet({ ...emptySnippetFormValues, ...values });
          setSelectedSnippetId(snippetId);
          setSelectedHostIdsOverride(null);
          setEditorOpen(false);
          setEditorTarget(null);
        }}
      />
    </>
  );
}
