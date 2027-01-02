import { useEffect, useRef } from "react";
import { closeSession } from "../../lib/backend-runtime";
import { createBackendSession } from "../../lib/api";
import { buildBackendConnection } from "../../lib/connections";
import { canRestoreSessionWithoutPrompt } from "../../lib/runtime-secrets";
import { hasBroadcastSender } from "../../store/broadcast-store";
import { useConnectionSecretsStore } from "../../store/connection-secrets-store";
import { useHostsStore } from "../../store/hosts-store";
import { useKnownHostsStore } from "../../store/known-hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { errorMessageFromUnknown } from "../../lib/error-message";
import { resolveEffectiveHostCredentials } from "../../lib/host-identity-resolver";

export function SessionRestoreManager() {
  const restoringPaneIdsRef = useRef(new Set<string>());
  const tabs = useSessionsStore((state) => state.tabs);
  const panes = useSessionsStore((state) => state.panes);
  const activeTabId = useSessionsStore((state) => state.activeTabId);
  const setPaneState = useSessionsStore((state) => state.setPaneState);
  const setPaneTransport = useSessionsStore((state) => state.setPaneTransport);
  const setPaneBackendSession = useSessionsStore((state) => state.setPaneBackendSession);
  const hosts = useHostsStore((state) => state.hosts);
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const secretsByHostId = useConnectionSecretsStore((state) => state.secretsByHostId);

  useEffect(() => {
    let cancelled = false;
    const inactiveTabIds = new Set(
      tabs.filter((tab) => tab.id !== activeTabId).map((tab) => tab.id)
    );

    const restoreInactiveSessions = async () => {
      const restoreCandidates = Object.values(panes).filter(
        (pane) =>
          pane.transport === "ssh" &&
          pane.reconnectOnRestore &&
          pane.connectionState !== "error" &&
          !pane.backendSessionId &&
          // #684: this restores tabs that have not been opened yet. A pane with
          // a terminal retries by itself, up to MAX_RECONNECT_ATTEMPTS; a
          // second connect from here would double that and undo its give-up.
          !hasBroadcastSender(pane.id) &&
          tabs.some((tab) => tab.paneIds.includes(pane.id) && inactiveTabIds.has(tab.id))
      );

      for (const pane of restoreCandidates) {
        const host = hosts.find((entry) => entry.id === pane.hostId);
        if (!host || resolveEffectiveHostCredentials(host).authMethod === "none") {
          continue;
        }

        const canRestore = await canRestoreSessionWithoutPrompt(host);
        if (cancelled) {
          return;
        }

        if (!canRestore) {
          if (pane.connectionState !== "pendingSecrets") {
            setPaneState(pane.id, "pendingSecrets");
          }
          continue;
        }

        if (restoringPaneIdsRef.current.has(pane.id)) {
          continue;
        }


        try {
          restoringPaneIdsRef.current.add(pane.id);
          setPaneTransport(pane.id, "ssh");
          setPaneState(pane.id, "connecting");
          void createBackendSession(
            // #489: the whole approved-key inventory, so a jump hop gets its
            // own approval too. Passing only the target's approval made a
            // re-approved jump host fall back to its stale pin on restore.
            buildBackendConnection(host, knownHosts)
          )
            .then(({ sessionId }) => {
              // The tab may have been closed while the connect was in
              // flight; the pane is then gone and setPaneBackendSession
              // would silently no-op, leaking the backend (SSH) session on
              // the remote host. Close it instead.
              if (!useSessionsStore.getState().panes[pane.id]) {
                void closeSession(sessionId).catch(() => {
                  // The session may already be gone; nothing else to clean up.
                });
                return;
              }
              setPaneBackendSession(pane.id, sessionId);
            })
            .catch((error) => {
              setPaneBackendSession(pane.id, undefined);
              const message = errorMessageFromUnknown(error);
              setPaneState(pane.id, "error", message);
            })
            .finally(() => {
              restoringPaneIdsRef.current.delete(pane.id);
            });
        } catch (error) {
          restoringPaneIdsRef.current.delete(pane.id);
          setPaneBackendSession(pane.id, undefined);
          const message = errorMessageFromUnknown(error);
          setPaneState(pane.id, "error", message);
        }
      }
    };

    void restoreInactiveSessions();

    return () => {
      cancelled = true;
    };
  }, [
    activeTabId,
    hosts,
    knownHosts,
    panes,
    secretsByHostId,
    setPaneBackendSession,
    setPaneState,
    setPaneTransport,
    tabs,
  ]);

  // Pending credentials are requested only by the pane's explicit Resume
  // action. Merely restoring or selecting a tab must not open a native prompt.
  return null;
}
