import { useMemo, useRef, useState } from "react";
import { useHostsStore } from "../../store/hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { useSnippetsStore } from "../../store/snippets-store";
import { pushToast } from "../../store/toast-store";
import { formatHostProtocol } from "../../types/host";
import type { SessionCommandHistoryEntry } from "../../types/session";
import { Modal } from "../common/Modal";
import { SnippetEditor } from "../snippets/SnippetEditor";

export function CommandHistory() {
  const history = useSessionsStore((state) => state.commandHistory);
  const clearHistory = useSessionsStore((state) => state.clearCommandHistory);
  const queueCommand = useSessionsStore((state) => state.queueCommandForHosts);
  const createSnippet = useSnippetsStore((state) => state.createSnippet);
  const hosts = useHostsStore((state) => state.hosts);
  const hostsById = useMemo(() => new Map(hosts.map((host) => [host.id, host])), [hosts]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [snippetSource, setSnippetSource] = useState<SessionCommandHistoryEntry | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const normalizedQuery = query.trim().toLowerCase();
  const filteredHistory = history.filter((entry) => {
    const host = hostsById.get(entry.hostId);
    return [
      entry.command,
      entry.outputPreview,
      host?.label,
      host?.hostname,
      host && formatHostProtocol(host.protocol),
      entry.transport,
    ]
      .join(" ")
      .toLowerCase()
      .includes(normalizedQuery);
  });

  const closeEditor = () => {
    setSnippetSource(null);
    requestAnimationFrame(() => trigger.current?.focus());
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        className="tw-workspace-action"
        onClick={() => {
          setQuery("");
          setOpen(true);
        }}
      >
        Command history
      </button>
      <Modal
        open={open}
        title="Command history"
        description="Commands sent to a session from Terminal appear here. Commands typed directly into a shell stay in that shell’s own history."
        className="max-w-2xl"
        onClose={() => setOpen(false)}
      >
        {history.length ? (
          <div className="grid gap-2">
            <div className="flex items-center gap-2">
              <input
                type="search"
                aria-label="Search command history"
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search commands, hosts, or output"
                className="min-w-0 flex-1 rounded-control border border-slate-700 bg-slate-950/80 px-3 py-2 text-slate-100"
              />
              <button
                type="button"
                aria-label="Clear command history"
                className="tw-workspace-action"
                onClick={() => {
                  clearHistory();
                  setQuery("");
                }}
              >
                Clear
              </button>
            </div>
            <p className="text-xs text-slate-400" role="status">
              {filteredHistory.length ? `${filteredHistory.length} of ${history.length} commands` : "No commands match your search."}
            </p>
            {filteredHistory.map((entry) => {
              const host = hostsById.get(entry.hostId);
              return (
                <div key={entry.id} className="grid gap-2 border-t border-slate-700/80 py-2">
                  <p className="text-xs text-slate-400">
                    {host ? `${host.label} · ${formatHostProtocol(host.protocol)}` : "Removed host"}
                    {" · "}
                    {new Date(entry.createdAt).toLocaleString([], {
                      month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
                    })}
                  </p>
                  <p className="whitespace-pre-wrap break-words font-mono text-sm text-slate-100">{entry.command}</p>
                  {entry.outputPreview ? (
                    <p className="line-clamp-3 whitespace-pre-wrap break-words font-mono text-xs text-slate-300">
                      {entry.outputPreview}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      aria-label={host ? `Run command again on ${host.label}` : "Run command again"}
                      disabled={!host}
                      className="tw-workspace-action"
                      onClick={() => {
                        if (!host) return;
                        queueCommand([host], entry.command, "Replay history command");
                        setOpen(false);
                      }}
                    >
                      Run again
                    </button>
                    <button
                      type="button"
                      className="tw-workspace-action"
                      onClick={() => {
                        setOpen(false);
                        setSnippetSource(entry);
                      }}
                    >
                      Save as snippet
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-slate-300">No commands have been recorded yet.</p>
        )}
      </Modal>
      {snippetSource ? (
        <SnippetEditor
          open
          initialCommand={snippetSource.command}
          hosts={hosts}
          onClose={closeEditor}
          onSave={(values) => {
            createSnippet(values);
            pushToast({ message: "Snippet saved", durationMs: 2500 });
            closeEditor();
          }}
        />
      ) : null}
    </>
  );
}
