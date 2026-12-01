import { useConnectionSecretsStore } from "./connection-secrets-store";
import { useHostsStore } from "./hosts-store";
import { useKeysStore } from "./keys-store";
import { useSessionsStore } from "./sessions-store";
import { useSnippetsStore } from "./snippets-store";
import { useTransfersStore } from "./transfers-store";

/**
 * What a host delete removed from the other stores, so an Undo can put it
 * back. The host record itself is stashed by the hosts store; these are the
 * links that pointed at it.
 */
export interface HostDeletionLinks {
  /** Keys that had this host assigned, so Undo can reassign them. */
  keyIds: string[];
  /** Snippets that targeted this host, so Undo can retarget them. */
  snippetIds: string[];
}

/**
 * Perform a complete cascade delete for a host.
 * This guarantees no stale references are left behind across the local inventory.
 *
 * The links the cascade removes are returned so an Undo can restore them. The
 * Keychain wipe is not among them: it is deferred to the hosts store's undo
 * window, so the credentials survive long enough for an Undo to be useful.
 */
export function deleteHostAndCascade(hostId: string): HostDeletionLinks {
  // 1. Capture the links this delete severs, before they are gone.
  const keyIds = useKeysStore
    .getState()
    .keys.filter((key) => key.assignedHostIds.includes(hostId))
    .map((key) => key.id);
  const snippetIds = useSnippetsStore
    .getState()
    .snippets.filter((snippet) => snippet.targetHostIds.includes(hostId))
    .map((snippet) => snippet.id);

  // 2. Core host deletion
  useHostsStore.getState().deleteHost(hostId);

  // 3. Cascade to Native / Connection Secrets. The in-memory copy goes at once
  //    so the credentials stop being offered; the Keychain entry is wiped by
  //    the hosts store when the undo window expires, not here.
  useConnectionSecretsStore.getState().clearHostSecretsCache(hostId);

  // 4. Cascade to Keys (unassign)
  useKeysStore.getState().unassignHostFromAll(hostId);

  // 5. Cascade to Snippets (remove from targets)
  useSnippetsStore.getState().removeHostFromAllTargets(hostId);

  // 6. Cascade to Sessions (close all panes/tabs attached to this host)
  useSessionsStore.getState().closePanesForHost(hostId);

  // 7. Cascade to Transfers (clear active context)
  const transfersState = useTransfersStore.getState();
  if (transfersState.activeHostId === hostId) {
    transfersState.setActiveHost(undefined);
  }

  return { keyIds, snippetIds };
}

/**
 * Restore the links a host delete severed: the keys it was assigned to and
 * the snippets that targeted it. The host record itself is restored by the
 * hosts store, which owns the undo window.
 */
export function restoreHostDeletionLinks(hostId: string, links: HostDeletionLinks) {
  for (const keyId of links.keyIds) {
    useKeysStore.getState().assignHost(keyId, hostId);
  }
  for (const snippetId of links.snippetIds) {
    useSnippetsStore.getState().addHostToTargets(snippetId, hostId);
  }
}
