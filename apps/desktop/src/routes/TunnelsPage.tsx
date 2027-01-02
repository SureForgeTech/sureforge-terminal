// Aggregated view of every active port-forward across all sessions. T14.
//
// Some clients have a dedicated Tunnels surface; we previously hid port
// forwards inside the right rail of the session workspace, so users
// couldn't see what was forwarded across the whole vault. This route
// iterates the active sessions (via sessions-store) and asks the
// backend for the forwards on each. Stopping a forward calls the
// existing deleteLocalForward API.

import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Modal } from "../components/common/Modal";
import { PortForwardPanel } from "../components/terminal/PortForwardPanel";
import { deleteLocalForward, listLocalForwards } from "../lib/api";
import { errorMessageFromUnknown } from "../lib/error-message";
import { collectForwardSessions } from "../lib/forward-sessions";
import { useHostsStore } from "../store/hosts-store";
import { useSessionsStore } from "../store/sessions-store";
import type { PortForwardRecord } from "../types/forward";
import { hostSupportsPortForwarding } from "../types/host";

interface ForwardRow {
  forward: PortForwardRecord;
  hostLabel: string;
  hostId: string | undefined;
}

export function TunnelsPage() {
  const hosts = useHostsStore((state) => state.hosts);
  const sessionTabs = useSessionsStore((state) => state.tabs);
  const sessionPanes = useSessionsStore((state) => state.panes);
  const [rows, setRows] = useState<ForwardRow[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState("");

  // Every pane's live backend session is a candidate for forward
  // enumeration (see collectForwardSessions).
  const activeSessions = useMemo(
    () => collectForwardSessions(sessionTabs, sessionPanes),
    [sessionPanes, sessionTabs]
  );

  const tunnelTargets = useMemo(() => {
    const seen = new Set<string>();
    return sessionTabs.flatMap((tab, tabIndex) =>
      tab.paneIds.flatMap((paneId, paneIndex) => {
        const pane = sessionPanes[paneId];
        if (!pane?.backendSessionId || seen.has(pane.backendSessionId)) {
          return [];
        }
        const hostId = pane.hostId || tab.hostId;
        const host = hosts.find((entry) => entry.id === hostId);
        if (
          pane.connectionState !== "connected" ||
          !host ||
          !hostSupportsPortForwarding(host.protocol)
        ) {
          return [];
        }
        seen.add(pane.backendSessionId);
        const hostSuffix = host.label !== tab.title ? ` (${host.label})` : "";
        const paneSuffix = tab.paneIds.length > 1 ? ` · Pane ${paneIndex + 1}` : "";
        return [
          {
            id: pane.backendSessionId,
            label: `${tab.title}${hostSuffix} · Tab ${tabIndex + 1}${paneSuffix}`,
          },
        ];
      })
    );
  }, [hosts, sessionPanes, sessionTabs]);

  const selectedTarget = tunnelTargets.find((target) => target.id === selectedSessionId);

  const refresh = useCallback(async () => {
    setBusy(true);
    setErrorMessage(undefined);
    try {
      const next: ForwardRow[] = [];
      for (const { sessionId, hostId } of activeSessions) {
        try {
          const result = await listLocalForwards(sessionId);
          const host = hosts.find((entry) => entry.id === hostId);
          for (const forward of result.forwards) {
            next.push({
              forward,
              hostId: host?.id,
              // Audit fix: when the host has been deleted from
              // inventory after the forward was created, surface that
              // explicitly rather than silently showing "Unknown host"
              // (which gives the user no path forward).
              hostLabel: host?.label ?? "(host deleted)",
            });
          }
        } catch {
          // Skip individual session failures so one bad session
          // doesn't blank the whole page.
        }
      }
      setRows(next);
    } finally {
      setBusy(false);
    }
  }, [activeSessions, hosts]);

  useEffect(() => {
    // #257: same shape as PortForwardPanel — refresh() reads live forwards from
    // the backend across every active session and resolves into setRows/setBusy.
    // That is synchronising with an external system, which is what an effect is
    // for; the setState lands in the promise callback, not synchronously in the
    // effect body, so there is no cascade for the rule to prevent here.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- backend fetch, not derived state
    void refresh();
  }, [refresh]);

  const handleStop = async (forwardId: string) => {
    try {
      await deleteLocalForward(forwardId);
      await refresh();
    } catch (error) {
      setErrorMessage(errorMessageFromUnknown(error));
    }
  };

  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3"
      aria-label="Active port forwards"
    >
      <header className="rounded-[20px] border border-slate-800/80 bg-slate-950/45 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-base font-semibold text-slate-50">Tunnels</h1>
            <p className="text-sm text-slate-400">
              {rows.length} active forward{rows.length === 1 ? "" : "s"} across {activeSessions.length} session
              {activeSessions.length === 1 ? "" : "s"}.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {tunnelTargets.length > 0 ? (
              <button
                type="button"
                onClick={(event) => {
                  // Some browsers do not focus a button on mouse click; keeping
                  // the trigger focused lets Modal restore focus on close.
                  event.currentTarget.focus();
                  setSelectedSessionId(
                    tunnelTargets.length === 1 ? tunnelTargets[0]!.id : ""
                  );
                  setAddOpen(true);
                }}
                className="rounded-xl bg-emerald-400 px-3 py-1.5 text-sm font-medium text-slate-950 transition hover:bg-emerald-300"
              >
                Add tunnel
              </button>
            ) : (
              <Link
                to="/hosts"
                className="rounded-xl border border-emerald-400/40 bg-emerald-400/10 px-3 py-1.5 text-sm font-medium text-emerald-200 transition hover:border-emerald-300 hover:text-white"
              >
                Connect an SSH host
              </Link>
            )}
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={busy}
              className="rounded-xl border border-slate-700 px-3 py-1.5 text-sm text-slate-200 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>
      </header>

      <Modal open={addOpen} title="Add tunnel" onClose={() => setAddOpen(false)}>
        {tunnelTargets.length > 0 ? (
          <>
            <label className="grid gap-1.5 text-sm text-slate-200">
              <span>Connected SSH session</span>
              <select
                autoFocus
                value={selectedTarget?.id ?? ""}
                onChange={(event) => setSelectedSessionId(event.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
              >
                <option value="">Choose a session</option>
                {tunnelTargets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.label}
                  </option>
                ))}
              </select>
            </label>
            {selectedTarget ? (
              <PortForwardPanel
                key={selectedTarget.id}
                sessionId={selectedTarget.id}
                onChange={() => void refresh()}
              />
            ) : null}
          </>
        ) : (
          <p className="text-sm text-slate-400">
            Connect an SSH host in{" "}
            <Link
              autoFocus
              to="/hosts"
              className="text-emerald-300 underline-offset-2 hover:underline"
            >
              Hosts
            </Link>{" "}
            to add a tunnel.
          </p>
        )}
      </Modal>

      {errorMessage ? (
        <div
          role="alert"
          className="rounded-2xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-sm text-rose-100"
        >
          {errorMessage}
        </div>
      ) : null}

      {rows.length === 0 ? (
        <div className="rounded-[24px] border border-dashed border-slate-700/80 bg-slate-950/40 px-6 py-10 text-center">
          <h2 className="text-base font-semibold text-slate-100">No active tunnels</h2>
          <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-slate-400">
            {tunnelTargets.length > 0
              ? "Add a tunnel to forward a port through a connected SSH session."
              : "Tunnels forward ports through an active SSH connection. Choose or open an SSH host to start."}
          </p>
        </div>
      ) : (
        <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[22px] border border-slate-800/80 bg-slate-950/55">
          <div className="grid grid-cols-[minmax(0,1fr)_120px_180px_180px_100px] gap-3 border-b border-slate-800/80 px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-slate-500">
            <span>Host</span>
            <span>Direction</span>
            <span>Local</span>
            <span>Remote</span>
            <span className="text-right">Manage</span>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {rows.map(({ forward, hostId, hostLabel }) => (
              <div
                key={forward.id}
                className="grid grid-cols-[minmax(0,1fr)_120px_180px_180px_100px] gap-3 border-b border-slate-900/80 px-3 py-2 text-sm text-slate-200"
                data-testid="tunnel-row"
                data-host-deleted={hostId === undefined ? "true" : undefined}
              >
                <span
                  className={
                    "truncate font-medium " +
                    (hostId === undefined ? "text-rose-200" : "text-slate-100")
                  }
                >
                  {hostLabel}
                </span>
                <span className="text-xs uppercase tracking-[0.16em] text-slate-400">
                  {forward.direction}
                </span>
                <span className="min-w-0">
                  <span
                    title={`${forward.localHost}:${forward.localPort}`}
                    className="block truncate font-mono text-[12px] text-slate-300"
                  >
                    {forward.localHost}:{forward.localPort}
                  </span>
                  {forward.exposedToNetwork ? (
                    <span
                      role="status"
                      className="mt-0.5 inline-block rounded-full border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[9px] uppercase tracking-[0.14em] text-amber-100"
                    >
                      Exposed to the network
                    </span>
                  ) : null}
                </span>
                <span
                  title={`${forward.remoteHost}:${forward.remotePort}`}
                  className="truncate font-mono text-[12px] text-slate-300"
                >
                  {forward.remoteHost}:{forward.remotePort}
                </span>
                <div className="flex items-center justify-end">
                  <button
                    type="button"
                    onClick={() => void handleStop(forward.id)}
                    className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-xs text-rose-200 transition hover:border-rose-400 hover:text-white"
                  >
                    Stop
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
