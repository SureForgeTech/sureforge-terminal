import { useCallback, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useHosts } from "../hooks/useHosts";
import { useListKeyboardNavigation } from "../hooks/useListKeyboardNavigation";
import { describeHostRuntime, formatEnvironmentVariables, formatHostAddress, formatRelativeTime } from "../lib/utils";
import { useAppStore } from "../store/app-store";
import { useConnectionSecretsStore } from "../store/connection-secrets-store";
import { useHostsStore } from "../store/hosts-store";
import { deleteHostAndCascade, restoreHostDeletionLinks } from "../store/cascade-actions";
import { pushUndoToast } from "../lib/undo-toast";
import { useKnownHostsStore } from "../store/known-hosts-store";
import { HostEditor } from "../components/hosts/HostEditor";
import { HostFilterBar } from "../components/hosts/HostFilterBar";
import { HostList } from "../components/hosts/HostList";
import { ImportSshCallout } from "../components/hosts/ImportSshCallout";
import { WelcomePanel } from "../components/hosts/WelcomePanel";
import { SshImportReportDialog } from "../components/hosts/SshImportReportDialog";
import { ConfirmDialog } from "../components/common/ConfirmDialog";
import {
  formatHostProtocol,
  hostSupportsJumpHosts,
  hostSupportsPortForwarding,
  hostSupportsSftp,
  hostSupportsTrustedKeys,
  emptyHostFormValues,
} from "../types/host";
import { launchHostSession } from "../lib/launch-host-session";
import { importSshConfigText, type SshConfigImportReport } from "../lib/ssh-config-import";
import { globSshConfigFiles, readSshConfigFile } from "../lib/ssh-config-fs";

// #113: quick-connect parser. Accepts the shapes a user actually types —
// `ssh user@host -p 2222`, `user@host:2222`, `user@host`, `host:22`, `host`
// — and returns the SSH fields, or null when there is no hostname. A bare
// host yields an empty username: quick connect never guesses a user, so the
// caller must refuse to connect until one is typed. Kept a pure module
// function so the connect handler stays declarative.
export function parseQuickConnect(
  raw: string
): { username: string; hostname: string; port: string } | null {
  let rest = raw.trim().replace(/^ssh\s+/i, "");
  if (!rest) {
    return null;
  }
  let port = "";
  const portFlag = rest.match(/\s-p\s+(\d+)/i);
  if (portFlag) {
    port = portFlag[1];
    rest = rest.replace(portFlag[0], "");
  }
  const token = rest.trim().split(/\s+/)[0] ?? "";
  if (!token) {
    return null;
  }
  let username = "";
  let hostPart = token;
  const at = token.lastIndexOf("@");
  if (at >= 0) {
    username = token.slice(0, at);
    hostPart = token.slice(at + 1);
  }
  if (!port) {
    const colon = hostPart.lastIndexOf(":");
    if (colon >= 0 && /^\d+$/.test(hostPart.slice(colon + 1))) {
      port = hostPart.slice(colon + 1);
      hostPart = hostPart.slice(0, colon);
    }
  }
  const hostname = hostPart.trim();
  if (!hostname) {
    return null;
  }
  return { username, hostname, port: port || "22" };
}

export function HostsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeGroup, setActiveGroup] = useState("all");
  const [activeTag, setActiveTag] = useState("all");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [quickConnect, setQuickConnect] = useState("");
  const [saveConfirmation, setSaveConfirmation] = useState<string | null>(null);
  const [hostPendingDelete, setHostPendingDelete] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<SshConfigImportReport | null>(null);
  const setQuery = useAppStore((state) => state.setSidebarSearch);
  const commandPaletteOpen = useAppStore((state) => state.commandPaletteOpen);
  const cheatsheetOpen = useAppStore((state) => state.cheatsheetOpen);
  const setHostSecrets = useConnectionSecretsStore((state) => state.setHostSecrets);
  const createHost = useHostsStore((state) => state.createHost);
  const updateHost = useHostsStore((state) => state.updateHost);
  const toggleFavorite = useHostsStore((state) => state.toggleFavorite);
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const removeKnownHost = useKnownHostsStore((state) => state.removeKnownHost);
  const { allHosts, filteredHosts, groups, tags } = useHosts({
    activeGroup,
    activeTag,
    favoritesOnly,
  });

  const editingHostId = searchParams.get("edit");
  const focusedHostId = searchParams.get("focus");
  const creatingHost = searchParams.get("new") === "1";
  const editingHost = allHosts.find((host) => host.id === editingHostId);
  const selectedHost =
    filteredHosts.find((host) => host.id === focusedHostId) ??
    allHosts.find((host) => host.id === focusedHostId) ??
    filteredHosts[0] ??
    allHosts[0];
  const hostsById = Object.fromEntries(allHosts.map((host) => [host.id, host]));
  const updateParams = (updates: Record<string, string | null>) => {
    const nextParams = new URLSearchParams(searchParams);

    Object.entries(updates).forEach(([key, value]) => {
      if (value) {
        nextParams.set(key, value);
      } else {
        nextParams.delete(key);
      }
    });

    // The save banner belongs to the result of the last save; opening the
    // editor again starts a new transaction, so it clears there rather
    // than lingering over the form the user is about to edit.
    if (updates.new === "1" || updates.edit) {
      setSaveConfirmation(null);
    }

    setSearchParams(nextParams);
  };


  const launchSession = async (hostId: string) => {
    const host = allHosts.find((entry) => entry.id === hostId);
    if (!host) {
      return;
    }
    const result = await launchHostSession(host);
    if (!result.ok || !result.tabId) {
      // Trust prompt rejected / scan failed. `launchHostSession` already
      // published the message to the app-shell banner, so it reaches the
      // screen from every connect entry point. This log keeps the surface
      // name for debugging.
      if (result.errorMessage) {
        console.warn(`[hosts] ${result.errorMessage}`);
      }
      return;
    }
    navigate(`/sessions?tabId=${result.tabId}`);
  };

  const resetFilters = () => {
    setActiveGroup("all");
    setActiveTag("all");
    setFavoritesOnly(false);
    setQuery("");
    updateParams({ focus: null });
  };

  // #113: quick-connect. Parse the typed target, persist it as an SSH host
  // (so it joins the inventory + Recent like any other), then launch through
  // the shared connect flow that handles the first-connect trust prompt.
  const quickConnectTarget = parseQuickConnect(quickConnect);
  // A parseable target without a username is still not connectable — the
  // parser no longer assumes "root", so the UI blocks and explains instead.
  const quickConnectNeedsUsername = Boolean(
    quickConnectTarget && !quickConnectTarget.username
  );
  const handleQuickConnect = async () => {
    if (!quickConnectTarget || !quickConnectTarget.username) {
      return;
    }
    const hostId = createHost({
      ...emptyHostFormValues,
      protocol: "ssh",
      // The guard above rejects an empty username, so the label always
      // carries it — `user@host` reads as the account being connected as.
      label: `${quickConnectTarget.username}@${quickConnectTarget.hostname}`,
      hostname: quickConnectTarget.hostname,
      username: quickConnectTarget.username,
      port: quickConnectTarget.port,
    });
    const host = useHostsStore.getState().hosts.find((entry) => entry.id === hostId);
    if (!host) {
      return;
    }
    setQuickConnect("");
    const result = await launchHostSession(host);
    if (!result.ok || !result.tabId) {
      if (result.errorMessage) {
        console.warn(`[quick-connect] ${result.errorMessage}`);
      }
      return;
    }
    navigate(`/sessions?tabId=${result.tabId}`);
  };

  // Single source of truth for the SSH-config import flow. Used by the
  // toolbar button, the cold-start WelcomePanel, and the ImportSshCallout
  // banner — all three should pop the same file picker.
  const openImportSshConfig = useCallback(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.onchange = (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = async (event) => {
          const content = event.target?.result as string;
          // Resolve `Include` directives via the native bridge when
          // available; falls back to "log and skip" in dev/web mode
          // where readSshConfigFile returns null.
          setImportReport(
            await importSshConfigText(content, {
              readFile: readSshConfigFile,
              globFiles: globSshConfigFiles,
              createHost,
            })
          );
        };
        reader.readAsText(file);
      }
    };
    input.click();
  }, [createHost]);

  // Keyboard navigation for the host list. Disabled while any dialog
  // (Add/Edit, delete confirm, import report) or the global palette /
  // cheatsheet is open, so j/k don't bleed through to the background.
  // Enter on the selected host launches the session — the same action as
  // the row's "Open" button. See QWEN review keyboard-first item.
  const navDisabled =
    creatingHost ||
    editingHost !== undefined ||
    hostPendingDelete !== null ||
    importReport !== null ||
    commandPaletteOpen ||
    cheatsheetOpen;
  useListKeyboardNavigation({
    itemIds: filteredHosts.map((host) => host.id),
    selectedId: selectedHost?.id,
    onSelect: (hostId) => updateParams({ focus: hostId }),
    onActivate: launchSession,
    enabled: !navDisabled,
  });

  return (
    <>
      <section className="flex h-full min-h-0 flex-col gap-2.5">
        {/* #113: first-class quick-connect at the top of the Hosts view. */}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleQuickConnect();
          }}
          className="flex items-center gap-2 rounded-surface border border-slate-800/80 bg-slate-950/45 px-3 py-2"
        >
          <span aria-hidden="true" className="shrink-0 font-mono text-[13px] text-slate-500">
            ssh
          </span>
          <input
            value={quickConnect}
            onChange={(event) => setQuickConnect(event.target.value)}
            placeholder="user@host -p 22"
            aria-label="Quick connect"
            aria-describedby={
              quickConnectNeedsUsername ? "quick-connect-username-hint" : undefined
            }
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-slate-100 outline-none placeholder:text-slate-500"
          />
          <button
            type="submit"
            disabled={!quickConnectTarget || quickConnectNeedsUsername}
            className="shrink-0 rounded-control bg-emerald-400 px-3 py-1.5 text-sm font-medium text-slate-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
          >
            Connect
          </button>
        </form>
        {quickConnectNeedsUsername ? (
          <p id="quick-connect-username-hint" className="text-xs text-amber-300">
            Add a username before connecting — quick connect assumes no default user
            (for example deploy@{quickConnectTarget?.hostname}).
          </p>
        ) : null}

        {saveConfirmation && !creatingHost && !editingHost ? (
          <div
            role="status"
            aria-label="Host save confirmation"
            className="flex items-center justify-between gap-3 rounded-surface border border-emerald-400/30 bg-emerald-400/5 px-4 py-3"
          >
            <p className="min-w-0 text-sm text-emerald-100">{saveConfirmation}</p>
            <button
              type="button"
              aria-label="Dismiss save confirmation"
              onClick={() => setSaveConfirmation(null)}
              className="shrink-0 rounded-md border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-400 transition hover:border-slate-500 hover:text-white"
            >
              ✕
            </button>
          </div>
        ) : null}

        {allHosts.length === 0 ? (
          // Cold-start: skip the filter bar + list entirely. WelcomePanel
          // has the three first-action CTAs the user needs.
          <div className="min-h-0 flex-1">
            <WelcomePanel
              onAddHost={() => updateParams({ new: "1", edit: null })}
              onImportSshConfig={openImportSshConfig}
            />
          </div>
        ) : (
          <>
            <HostFilterBar
              groups={groups}
              tags={tags}
              activeGroup={activeGroup}
              activeTag={activeTag}
              favoritesOnly={favoritesOnly}
              total={allHosts.length}
              shown={filteredHosts.length}
              onGroupChange={setActiveGroup}
              onTagChange={setActiveTag}
              onFavoritesToggle={() => setFavoritesOnly((current) => !current)}
              onAddHost={() => updateParams({ new: "1", edit: null })}
              onImportSshConfig={openImportSshConfig}
              onResetFilters={resetFilters}
            />
            <ImportSshCallout onImport={openImportSshConfig} />

            <div className="min-h-0 flex-1">
              <HostList
                hosts={filteredHosts}
                hostsById={hostsById}
                selectedHostId={selectedHost?.id}
                onSelect={(hostId) => updateParams({ focus: hostId })}
                onConnect={launchSession}
                onEdit={(hostId) => updateParams({ edit: hostId, new: null, focus: hostId })}
                onDelete={setHostPendingDelete}
                onToggleFavorite={toggleFavorite}
                onCreateHost={() => updateParams({ new: "1", edit: null })}
            renderExpandedContent={(host) => {
              const trustedKnownHost = hostSupportsTrustedKeys(host.protocol)
                ? knownHosts.find(
                    (knownHost) => knownHost.hostname === host.hostname && knownHost.port === host.port
                  )
                : undefined;
              const environmentLines = formatEnvironmentVariables(host.environment)
                .split("\n")
                .filter(Boolean);
              const visibleTags = host.tags.filter(
                (tag) => tag.trim().toLowerCase() !== "favorite"
              );

              // #105: progressive disclosure. The expansion groups every
              // host detail into three calm sections — Connection, Trust &
              // activity, Environment & notes — instead of nine bordered
              // cards. The outer wrapper (HostList) owns the only border, so
              // sections here use light top-rules, not nested card chrome.
              return (
                <div className="space-y-3 text-[13px]">
                  <section>
                    <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-slate-400">
                      Connection
                    </p>
                    <dl className="mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                      <div className="flex gap-3">
                        <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Identity</dt>
                        <dd className="min-w-0 text-slate-200">
                          {host.protocol === "ssh"
                            ? host.keyLabel || "Not assigned yet"
                            : formatHostAddress(host)}
                        </dd>
                      </div>
                      <div className="flex gap-3">
                        <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Runtime</dt>
                        <dd className="min-w-0 text-slate-200">
                          {host.protocol === "ssh"
                            ? hostSupportsPortForwarding(host.protocol)
                              ? `${host.forwardingCount} forwards · ${environmentLines.length} env`
                              : formatHostProtocol(host.protocol)
                            : `Native shell bridge · ${environmentLines.length} env`}
                        </dd>
                      </div>
                      <div className="flex gap-3 sm:col-span-2">
                        <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Path</dt>
                        <dd className="min-w-0 text-slate-400">
                          {describeHostRuntime(
                            host,
                            host.jumpHostId && hostsById[host.jumpHostId]
                              ? hostsById[host.jumpHostId].label
                              : undefined
                          )}
                        </dd>
                      </div>
                      {hostSupportsJumpHosts(host.protocol) ? (
                        <div className="flex gap-3">
                          <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Jump host</dt>
                          <dd className="min-w-0 text-slate-200">
                            {host.jumpHostId && hostsById[host.jumpHostId]
                              ? hostsById[host.jumpHostId].label
                              : "Direct"}
                          </dd>
                        </div>
                      ) : null}
                      {hostSupportsSftp(host.protocol) ? (
                        <div className="flex gap-3">
                          <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">SFTP root</dt>
                          <dd className="min-w-0 text-slate-200">{host.sftpRoot}</dd>
                        </div>
                      ) : null}
                      {visibleTags.length ? (
                        <div className="flex gap-3 sm:col-span-2">
                          <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Tags</dt>
                          <dd className="min-w-0 text-slate-400">{visibleTags.join(" · ")}</dd>
                        </div>
                      ) : null}
                    </dl>
                  </section>

                  <section className="border-t border-slate-800/60 pt-3">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-slate-400">
                      Trust &amp; activity
                    </p>
                    <dl className="mt-2 grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
                      {hostSupportsTrustedKeys(host.protocol) ? (
                        <div className="flex gap-3 sm:col-span-2">
                          <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Known host</dt>
                          <dd className="min-w-0 space-y-1">
                            <p className="text-slate-200">
                              {trustedKnownHost ? `${trustedKnownHost.algorithm} · trusted` : "Unverified"}
                            </p>
                            {trustedKnownHost ? (
                              <p className="break-all text-[11px] text-slate-500">{trustedKnownHost.fingerprint}</p>
                            ) : null}
                            <p className="text-[11px] text-slate-500">
                              Policy:{" "}
                              {host.hostKeyPolicy === "requireTrusted"
                                ? "Trusted key required"
                                : "Unknown keys allowed"}
                            </p>
                            <div className="flex flex-wrap gap-2 pt-1">
                              <button
                                type="button"
                                onClick={() =>
                                  navigate(`/keys?scanHost=${encodeURIComponent(host.id)}&autoScan=1`)
                                }
                                className="rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-slate-500 hover:text-white"
                              >
                                Manage trust
                              </button>
                              {trustedKnownHost ? (
                                <button
                                  type="button"
                                  onClick={() => removeKnownHost(trustedKnownHost.id)}
                                  className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-white"
                                >
                                  Revoke trust
                                </button>
                              ) : null}
                            </div>
                          </dd>
                        </div>
                      ) : (
                        <div className="flex gap-3 sm:col-span-2">
                          <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Trust</dt>
                          <dd className="min-w-0 space-y-1">
                            <p className="text-slate-200">No network trust required</p>
                            <p className="text-[11px] text-slate-500">
                              {host.protocol === "localShell"
                                ? "Local shell sessions stay on this workstation."
                                : host.protocol === "telnet"
                                  ? "Telnet sessions use the native PTY bridge and do not rely on SSH trust metadata."
                                  : host.protocol === "serial"
                                    ? "Serial sessions connect to a local device path and do not use network trust."
                                    : `${formatHostProtocol(host.protocol)} sessions use the native bridge without separate SSH trust metadata.`}
                            </p>
                          </dd>
                        </div>
                      )}
                      <div className="flex gap-3">
                        <dt className="w-24 shrink-0 text-[11px] leading-5 text-slate-500">Last used</dt>
                        <dd className="min-w-0 text-slate-200">{formatRelativeTime(host.lastConnectedAt)}</dd>
                      </div>
                    </dl>
                  </section>

                  <section className="border-t border-slate-800/60 pt-3">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-slate-400">
                      Environment &amp; notes
                    </p>
                    <div className="mt-2 grid gap-x-6 gap-y-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)]">
                      <div>
                        <p className="text-[11px] leading-5 text-slate-500">Session environment</p>
                        <pre className="mt-1 whitespace-pre-wrap break-all rounded-xl bg-slate-950/70 px-3 py-2 text-[11px] leading-5 text-cyan-100">
                          {environmentLines.length ? environmentLines.join("\n") : "No env overrides"}
                        </pre>
                      </div>
                      <div>
                        <p className="text-[11px] leading-5 text-slate-500">Operator note</p>
                        <p className="mt-1 leading-6 text-slate-300">
                          {host.note || "No note recorded for this host yet."}
                        </p>
                      </div>
                    </div>
                  </section>
                </div>
              );
            }}
              />
            </div>
          </>
        )}
      </section>

      <HostEditor
        key={editingHost?.id ?? (creatingHost ? "new" : "closed")}
        open={creatingHost || Boolean(editingHost)}
        host={editingHost}
        onClose={() => updateParams({ new: null, edit: null })}
        onSave={(values) => {
          const hostId = editingHost
            ? updateHost(editingHost.id, values)
            : createHost(values);
          const wasEdit = Boolean(editingHost);
          setHostSecrets(hostId, {
            password: values.password,
            passphrase: values.passphrase,
          });
          setSaveConfirmation(
            `Host "${values.label}" ${wasEdit ? "updated" : "created"}.`
          );
          updateParams({ new: null, edit: null, focus: hostId });
        }}
      />

      <ConfirmDialog
        open={Boolean(hostPendingDelete)}
        title="Delete host"
        description="This deletes the host, wipes its saved credentials, removes it from every snippet's targets, and closes its open tabs now. Its trusted host key and identity are kept, but the host is unassigned from them."
        confirmLabel="Delete host"
        onCancel={() => setHostPendingDelete(null)}
        onConfirm={() => {
          if (hostPendingDelete) {
            const deletedHostId = hostPendingDelete;
            // The label is read before the delete, while the record is still
            // in the inventory.
            const deletedLabel = hostsById[deletedHostId]?.label ?? deletedHostId;
            const links = deleteHostAndCascade(deletedHostId);
            setHostPendingDelete(null);
            updateParams({ focus: null, edit: null });
            // UX-19: the delete is undoable within the hosts store's undo
            // window. Undo restores the host record and the links the cascade
            // severed; the Keychain wipe waits for that window to expire.
            pushUndoToast("hosts", `Deleted host "${deletedLabel}"`, () => {
              // Bound to this host's id: a no-op if a newer delete replaced it.
              const restored = useHostsStore.getState().restoreDeletedHost(deletedHostId);
              if (restored) {
                restoreHostDeletionLinks(deletedHostId, links);
              }
            });
          }
        }}
      />

      <SshImportReportDialog report={importReport} onClose={() => setImportReport(null)} />
    </>
  );
}
