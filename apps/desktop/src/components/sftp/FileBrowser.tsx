import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createRemoteDirectory,
  deleteRemoteEntry,
  downloadRemoteFile,
  listRemoteDirectory,
  renameRemoteEntry,
  uploadRemoteFile,
} from "../../lib/api";
import { buildBackendConnection } from "../../lib/connections";
import { ensureRuntimeSecrets } from "../../lib/runtime-secrets";
import { formatBytes, formatHostAddress } from "../../lib/utils";
import { formatBackendFailure } from "../../lib/backend-failure-messages";
import { useKnownHostsStore } from "../../store/known-hosts-store";
import { useTransfersStore } from "../../store/transfers-store";
import type { HostRecord } from "../../types/host";
import { createLatestRequestGuard } from "../../lib/latest-request";
import type { RemoteFileEntry } from "../../types/transfer";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Modal } from "../common/Modal";
import { FileList } from "./FileList";

type DraftActionMode = "folder" | "rename";

interface DraftActionState {
  mode: DraftActionMode;
  value: string;
}

interface FileBrowserProps {
  host: HostRecord;
}

function getParentPath(path: string) {
  if (path === "/") {
    return "/";
  }

  const segments = path.split("/").filter(Boolean);
  segments.pop();
  return segments.length ? `/${segments.join("/")}` : "/";
}

function joinRemotePath(basePath: string, childName: string) {
  const normalizedChild = childName.trim().replace(/^\/+/, "");
  if (!normalizedChild) {
    return basePath;
  }

  return basePath === "/" ? `/${normalizedChild}` : `${basePath.replace(/\/+$/, "")}/${normalizedChild}`;
}

/**
 * The path an uploaded file is written to.
 *
 * #186: a file name may carry spaces that matter — "  report.txt" is a
 * different name from "report.txt" — and trimming it wrote the file under a
 * name the user never chose, silently replacing whatever was there. Only a
 * leading slash is stripped; the name is used as the user wrote it.
 */
function joinUploadPath(basePath: string, fileName: string) {
  const child = fileName.replace(/^\/+/, "");
  if (!child) {
    return basePath;
  }

  return basePath === "/" ? `/${child}` : `${basePath.replace(/\/+$/, "")}/${child}`;
}

function promptLabels(mode: DraftActionMode) {
  if (mode === "folder") {
    return {
      title: "Create remote folder",
      description: "Add a new directory inside the current remote path.",
      placeholder: "Folder name",
      action: "Create folder",
    };
  }

  return {
    title: "Rename remote entry",
    description: "Update the selected remote file or folder name.",
    placeholder: "New name",
    action: "Rename",
  };
}

export function FileBrowser({ host }: FileBrowserProps) {
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const queueTransfer = useTransfersStore((state) => state.queueTransfer);
  const markTransferRunning = useTransfersStore((state) => state.markTransferRunning);
  const completeTransfer = useTransfersStore((state) => state.completeTransfer);
  const failTransfer = useTransfersStore((state) => state.failTransfer);
  const rememberRemotePath = useTransfersStore((state) => state.rememberRemotePath);
  const remotePathByHost = useTransfersStore((state) => state.remotePathByHost);

  const currentPath = remotePathByHost[host.id] ?? host.sftpRoot ?? "/";
  const [draftPath, setDraftPath] = useState(currentPath);
  const [search, setSearch] = useState("");
  const [entries, setEntries] = useState<RemoteFileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [browserLocked, setBrowserLocked] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string>();
  const [selectedEntry, setSelectedEntry] = useState<RemoteFileEntry>();
  const [draftAction, setDraftAction] = useState<DraftActionState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RemoteFileEntry>();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const browseInteractionRef = useRef(false);
  /*
   * #182: latest-request-wins. Navigating A then B quickly used to let A's late
   * response overwrite B — entries from one directory under another's
   * breadcrumb, with rename/delete then acting on the wrong one.
   */
  const loadGuardRef = useRef(createLatestRequestGuard());
  const activeHostRef = useRef<string | undefined>(host.id);
  useEffect(() => {
    activeHostRef.current = host.id;
    return () => { activeHostRef.current = undefined; };
  }, [host.id]);

  /*
   * #186: a host switch invalidates everything chosen on the previous host.
   * The listing, the selection and any open question — a delete
   * confirmation, a rename prompt — belong to the host they were opened
   * against. Without this, Delete, Rename and Download handed the PREVIOUS
   * host's path to the NEW host's connection.
   *
   * The reset happens while rendering, not in an effect: this is the state
   * adjusting React asks for when a prop changes, and an effect would let a
   * frame of the previous host's listing reach the screen.
   */
  const [previousHostId, setPreviousHostId] = useState(host.id);
  if (previousHostId !== host.id) {
    setPreviousHostId(host.id);
    setEntries([]);
    setSelectedEntry(undefined);
    setDeleteTarget(undefined);
    setDraftAction(null);
    setBrowserLocked(false);
    setErrorMessage(undefined);
  }

  const loadDirectory = useCallback(async (targetPath: string, interactive = false) => {
    // Claimed before any await, so a second navigation supersedes this one even
    // if it starts while this is still resolving credentials.
    const token = loadGuardRef.current.begin();
    const requestHostId = host.id;
    // Current means: this is still the newest request, AND the host has not
    // changed under it. An answer from the previous host is not the answer
    // for the host now on screen.
    const isCurrent = () =>
      loadGuardRef.current.isCurrent(token) && activeHostRef.current === requestHostId;
    setLoading(true);
    setErrorMessage(undefined);

    try {
      const readyForConnection = await ensureRuntimeSecrets(host, "Browse remote files", {
        interactive,
      });
      if (!isCurrent()) {
        return;
      }
      if (!readyForConnection) {
        setBrowserLocked(true);
        setEntries([]);
        setSelectedEntry(undefined);
        return;
      }

      setBrowserLocked(false);
      const result = await listRemoteDirectory(buildBackendConnection(host, knownHosts), targetPath);
      // The check that actually closes the bug: a superseded load commits
      // nothing — not the path, not the entries, not the selection. A load
      // that belongs to a host that is no longer on screen commits nothing
      // either.
      if (!isCurrent()) {
        return;
      }
      rememberRemotePath(host.id, result.path);
      setEntries(result.entries);
      setSelectedEntry((current) =>
        current ? result.entries.find((entry) => entry.path === current.path) : undefined
      );
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      setErrorMessage(formatBackendFailure(error));
      setEntries([]);
      // The selection belonged to the listing that failed: keeping it would
      // leave an entry on screen that the host no longer reports.
      setSelectedEntry(undefined);
    } finally {
      // Also guarded: a stale load clearing `loading` would hide the spinner
      // for the request that is still genuinely in flight.
      if (isCurrent()) {
        setLoading(false);
      }
    }
  }, [host, knownHosts, rememberRemotePath]);

  /*
   * #182: this stops the UI waiting; it does not stop the server. The request is
   * not abortable — listRemoteDirectory takes no signal, and under Tauri it goes
   * through invokeTauriCommand, which has none — so what this genuinely provides
   * is that a late result commits nothing. The wording says the LOAD was
   * cancelled for that reason.
   */
  const cancelLoad = useCallback(() => {
    loadGuardRef.current.cancel();
    setLoading(false);
    setErrorMessage("Directory load cancelled.");
  }, []);

  useEffect(() => {
    if (!remotePathByHost[host.id] && host.sftpRoot) {
      rememberRemotePath(host.id, host.sftpRoot);
    }
  }, [host.id, host.sftpRoot, rememberRemotePath, remotePathByHost]);

  // #257: was a useEffect on [currentPath] that only mirrored currentPath into
  // the editable draft. That is derived state, not synchronisation with an
  // external system, so React's guidance is to adjust it during render — the
  // re-render happens before paint and costs no extra pass. The user's in-progress
  // edit is still preserved between navigations, because this only resets when
  // currentPath itself changes.
  const [previousCurrentPath, setPreviousCurrentPath] = useState(currentPath);
  if (currentPath !== previousCurrentPath) {
    setPreviousCurrentPath(currentPath);
    setDraftPath(currentPath);
  }

  useEffect(() => {
    const interactive = browseInteractionRef.current;
    browseInteractionRef.current = false;
    void loadDirectory(currentPath, interactive);
  }, [currentPath, loadDirectory]);

  const navigateToPath = (targetPath: string, interactive = true) => {
    browseInteractionRef.current = interactive;
    rememberRemotePath(host.id, targetPath);
  };

  const filteredEntries = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) {
      return entries;
    }

    return entries.filter((entry) => `${entry.name} ${entry.path}`.toLowerCase().includes(query));
  }, [entries, search]);

  const selectedPath = selectedEntry?.path;
  // An entry the listing could not read is listed, but no action may be
  // offered on it: the path it carries was built from a name that may belong
  // to another file.
  const selectedBlockedReason = selectedEntry?.actionBlockedReason ?? undefined;
  const canDownload = selectedEntry?.kind === "file" && !selectedBlockedReason;
  const canRename = Boolean(selectedEntry) && !selectedBlockedReason;
  const canDelete = Boolean(selectedEntry) && !selectedBlockedReason;

  const runTransfer = async (
    values: Parameters<typeof queueTransfer>[0],
    action: () => Promise<void>
  ) => {
    const transferId = queueTransfer(values);
    markTransferRunning(transferId);

    try {
      await action();
      completeTransfer(transferId);
    } catch (error) {
      failTransfer(transferId, formatBackendFailure(error));
      throw error;
    }
  };

  const submitDraftAction = async () => {
    if (!draftAction) {
      return;
    }

    const nextName = draftAction.value.trim();
    if (!nextName) {
      return;
    }

    try {
      const readyForConnection = await ensureRuntimeSecrets(host, "Manage remote files");
      if (!readyForConnection) {
        return;
      }

      if (draftAction.mode === "folder") {
        await runTransfer(
          {
            direction: "remote",
            hostId: host.id,
            hostLabel: host.label,
            name: `mkdir ${nextName}`,
            remotePath: joinRemotePath(currentPath, nextName),
          },
          async () => {
            await createRemoteDirectory(
              buildBackendConnection(host, knownHosts),
              joinRemotePath(currentPath, nextName)
            );
          }
        );
      } else if (selectedEntry) {
        const nextPath = joinRemotePath(getParentPath(selectedEntry.path), nextName);
        await runTransfer(
          {
            direction: "remote",
            hostId: host.id,
            hostLabel: host.label,
            name: `rename ${selectedEntry.name}`,
            remotePath: nextPath,
          },
          async () => {
            await renameRemoteEntry(
              buildBackendConnection(host, knownHosts),
              selectedEntry.path,
              nextPath
            );
          }
        );
      }

      setDraftAction(null);
      const latestPath = useTransfersStore.getState().remotePathByHost[host.id] ?? host.sftpRoot ?? "/";
      if (activeHostRef.current === host.id && latestPath === currentPath) {
        await loadDirectory(currentPath);
      }
    } catch (error) {
      setErrorMessage(formatBackendFailure(error));
    }
  };

  const handleUpload = async (file: File) => {
    // The name is used as the user wrote it: a trimmed name would write the
    // file under a name the queue never showed.
    const remotePath = joinUploadPath(currentPath, file.name);

    try {
      const readyForConnection = await ensureRuntimeSecrets(host, "Upload file");
      if (!readyForConnection) {
        return;
      }

      await runTransfer(
        {
          direction: "upload",
          hostId: host.id,
          hostLabel: host.label,
          name: file.name,
          remotePath,
          bytes: file.size,
        },
        async () => {
          await uploadRemoteFile(buildBackendConnection(host, knownHosts), remotePath, file);
        }
      );
      const latestPath = useTransfersStore.getState().remotePathByHost[host.id] ?? host.sftpRoot ?? "/";
      if (activeHostRef.current === host.id && latestPath === currentPath) {
        await loadDirectory(currentPath);
      }
    } catch (error) {
      setErrorMessage(formatBackendFailure(error));
    }
  };

  const handleDownload = async () => {
    if (!selectedEntry || selectedEntry.kind !== "file") {
      return;
    }

    try {
      const readyForConnection = await ensureRuntimeSecrets(host, "Download file");
      if (!readyForConnection) {
        return;
      }

      await runTransfer(
        {
          direction: "download",
          hostId: host.id,
          hostLabel: host.label,
          name: selectedEntry.name,
          remotePath: selectedEntry.path,
          bytes: selectedEntry.size,
        },
        async () => {
          const { blob, filename } = await downloadRemoteFile(
            buildBackendConnection(host, knownHosts),
            selectedEntry.path
          );
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = filename;
          anchor.click();
          URL.revokeObjectURL(url);
        }
      );
    } catch (error) {
      setErrorMessage(formatBackendFailure(error));
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) {
      return;
    }

    try {
      const readyForConnection = await ensureRuntimeSecrets(host, "Delete remote entry");
      if (!readyForConnection) {
        return;
      }

      await runTransfer(
        {
          direction: "remote",
          hostId: host.id,
          hostLabel: host.label,
          name: `delete ${deleteTarget.name}`,
          remotePath: deleteTarget.path,
        },
        async () => {
          await deleteRemoteEntry(
            buildBackendConnection(host, knownHosts),
            deleteTarget.path,
            deleteTarget.kind === "directory"
          );
        }
      );
      setDeleteTarget(undefined);
      if (selectedEntry?.path === deleteTarget.path) {
        setSelectedEntry(undefined);
      }
      const latestPath = useTransfersStore.getState().remotePathByHost[host.id] ?? host.sftpRoot ?? "/";
      if (activeHostRef.current === host.id && latestPath === currentPath) {
        await loadDirectory(currentPath);
      }
    } catch (error) {
      setErrorMessage(formatBackendFailure(error));
    }
  };

  const draftCopy = draftAction ? promptLabels(draftAction.mode) : undefined;
  // T15 / M12: drag-from-Finder upload via HTML5 drag-and-drop. The
  // same handler covers both runtimes:
  //   - Browser preview: standard onDrop with DataTransfer.files.
  //   - Tauri ship: tauri.conf.json windows[0].dragDropEnabled is set
  //     to false so the webview receives standard HTML5 events
  //     instead of Tauri's intercepted-path events. This is the
  //     simpler shape — no Rust-side file reader, no synthetic File
  //     construction — and it works because the webview's DataTransfer
  //     surfaces the actual files when Tauri's interception is off.
  const [dragActive, setDragActive] = useState(false);

  return (
    <>
      <section
        className={
          "flex h-full min-h-0 flex-col rounded-[22px] border border-slate-800/80 bg-slate-950/50 transition" +
          (dragActive ? " ring-2 ring-emerald-400/60" : "")
        }
        onDragOver={(event) => {
          // Only accept the drop if files are being dragged. Without
          // this check arbitrary text drags would highlight the panel.
          if (!event.dataTransfer.types.includes("Files")) {
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          if (!dragActive) {
            setDragActive(true);
          }
        }}
        onDragLeave={(event) => {
          // Only clear the highlight if the leave is truly leaving the
          // container — not just crossing a child node boundary.
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
            return;
          }
          setDragActive(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) {
            return;
          }
          event.preventDefault();
          setDragActive(false);
          const files = Array.from(event.dataTransfer.files);
          for (const file of files) {
            void handleUpload(file);
          }
        }}
        data-testid="sftp-file-browser">
        <div className="grid gap-3 border-b border-slate-800/80 px-3.5 py-2.5 xl:grid-cols-[minmax(0,1fr)_auto]">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-emerald-300">
              Remote files · {host.label}
            </p>
            <div role="group" aria-label="Navigate remote files" className="mt-1.5 flex gap-2">
              <input
                aria-label="Remote path"
                value={draftPath}
                onChange={(event) => setDraftPath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    navigateToPath(draftPath.trim() || host.sftpRoot || "/");
                  }
                }}
                className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-1.5 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
              />
              <button
                type="button"
                onClick={() => navigateToPath(draftPath.trim() || host.sftpRoot || "/")}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Go
              </button>
              <button
                type="button"
                onClick={() => navigateToPath(host.sftpRoot || "/")}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Root
              </button>
              <button
                type="button"
                onClick={() => navigateToPath(getParentPath(currentPath))}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Up
              </button>
              <button
                type="button"
                onClick={() => void loadDirectory(currentPath, true)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Refresh
              </button>
            </div>
          </div>

          <div className="flex flex-col items-start gap-1 xl:items-end">
            <div role="group" aria-label="File actions" className="flex flex-wrap items-start gap-2 xl:justify-end">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Upload
              </button>
              <button
                type="button"
                onClick={() => setDraftAction({ mode: "folder", value: "" })}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                New folder
              </button>
              <button
                type="button"
                disabled={!canDownload}
                title="Download the selected file to your Downloads folder"
                onClick={() => void handleDownload()}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition enabled:hover:border-slate-500 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                Download
              </button>
              <button
                type="button"
                disabled={!canRename}
                title="Rename the selected file or folder"
                onClick={() =>
                  selectedEntry && setDraftAction({ mode: "rename", value: selectedEntry.name })
                }
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-200 transition enabled:hover:border-slate-500 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                Rename
              </button>
              <button
                type="button"
                disabled={!canDelete}
                title="Delete the selected file or folder after confirmation"
                onClick={() => setDeleteTarget(selectedEntry)}
                className="rounded-lg border border-rose-500/40 px-3 py-1.5 text-xs text-rose-200 transition enabled:hover:border-rose-400 enabled:hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                Delete
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              Download saves the file to your Downloads folder on this Mac.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-b border-slate-800/80 px-3.5 py-2">
          <div className="min-w-0">
            <p className="truncate text-xs text-slate-400">
              {formatHostAddress(host)}
            </p>
            <p className="mt-1 truncate text-[11px] text-slate-500">
              {selectedEntry
                ? `${selectedEntry.kind} · ${selectedEntry.path} · ${formatBytes(selectedEntry.size)}`
                : "Select a file or folder to run operations."}
            </p>
            {selectedBlockedReason ? (
              <p className="mt-1 text-[11px] text-amber-300">
                {selectedBlockedReason} No action is offered on this entry.
              </p>
            ) : null}
          </div>
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Filter files"
            className="w-[180px] rounded-lg border border-slate-800 bg-slate-950/80 px-3 py-1.5 text-xs text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
          />
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-3.5 py-2.5">
          {errorMessage ? (
            <div role="alert" className="mb-3 shrink-0 rounded-[18px] border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-100">
              {errorMessage}
            </div>
          ) : null}

          {loading ? (
            <div className="rounded-[22px] border border-slate-800/80 bg-slate-950/70 px-4 py-10 text-center text-sm text-slate-500">
              <p>Loading remote directory…</p>
              {/*
                #182: without this there was no way out of a load against a
                server that is connected but unresponsive — `loading` stayed true
                forever.
              */}
              <button
                type="button"
                onClick={cancelLoad}
                className="mt-3 rounded-control border border-slate-700/80 px-3 py-1 text-[11px] font-semibold uppercase tracking-label text-slate-300 hover:border-slate-500 hover:text-slate-100"
              >
                Cancel
              </button>
            </div>
          ) : browserLocked ? (
            <div className="rounded-[22px] border border-dashed border-slate-800/80 bg-slate-950/70 px-6 py-10 text-center">
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-emerald-300">
                Remote browser locked
              </p>
              <p className="mt-2 text-sm leading-6 text-slate-300">
                Browse requests stay passive until you explicitly unlock runtime credentials for{" "}
                {host.label}.
              </p>
              <button
                type="button"
                onClick={() => void loadDirectory(currentPath, true)}
                className="mt-4 rounded-xl bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300"
              >
                Unlock and browse
              </button>
            </div>
          ) : (
            <div className="min-h-0 flex-1">
              <FileList
                currentPath={currentPath}
                entries={filteredEntries}
                selectedPath={selectedPath}
                onNavigateUp={() => navigateToPath(getParentPath(currentPath))}
                onSelect={setSelectedEntry}
                onOpen={(entry) => {
                  setSelectedEntry(entry);
                  if (entry.kind === "directory" && !entry.actionBlockedReason) {
                    navigateToPath(entry.path);
                  }
                }}
              />
            </div>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) {
              void handleUpload(file);
            }
            event.target.value = "";
          }}
        />
      </section>

      <Modal
        open={Boolean(draftAction && draftCopy)}
        title={draftCopy?.title ?? ""}
        description={draftCopy?.description}
        onClose={() => setDraftAction(null)}
        className="max-w-lg"
        footer={
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setDraftAction(null)}
              className="rounded-xl border border-slate-700 px-4 py-2 text-sm text-slate-300 transition hover:border-slate-500 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void submitDraftAction()}
              className="rounded-xl bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300"
            >
              {draftCopy?.action}
            </button>
          </div>
        }
      >
        <input
          autoFocus
          value={draftAction?.value ?? ""}
          onChange={(event) =>
            setDraftAction((current) => (current ? { ...current, value: event.target.value } : current))
          }
          placeholder={draftCopy?.placeholder}
          className="w-full rounded-2xl border border-slate-700 bg-slate-950/80 px-4 py-3 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
        />
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Delete remote entry"
        description={
          deleteTarget
            ? `Delete ${deleteTarget.path}? Non-empty folders will be rejected by the backend.`
            : ""
        }
        confirmLabel="Delete"
        onCancel={() => setDeleteTarget(undefined)}
        onConfirm={() => void handleDelete()}
      />
    </>
  );
}
