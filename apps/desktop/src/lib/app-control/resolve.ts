// #765: resolve caller-supplied ids against the local inventory.
//
// An id in an app-control URL is only a lookup key. What the confirmation
// dialog shows — and what the action acts on — is the resolved local record,
// never the opaque id alone.

import { sandboxConversationHost } from "../sandbox-conversations";
import { sandboxTargets } from "../sandbox-targets";
import { useHostsStore } from "../../store/hosts-store";
import { useSessionsStore } from "../../store/sessions-store";
import { formatHostProtocol, type HostRecord } from "../../types/host";
import { formatHostAddress } from "../utils";

export interface ResolvedAppControlTarget {
  kind: "open";
  host: HostRecord;
  label: string;
  address: string;
  protocol: string;
}

export interface ResolvedAppControlTab {
  kind: "focus" | "notice";
  tabId: string;
  title: string;
  hostLabel: string;
  hostAddress: string;
  hostProtocol: string;
}

function describeHost(host: HostRecord) {
  return {
    label: host.label,
    address: formatHostAddress(host),
    protocol: formatHostProtocol(host.protocol),
  };
}

export function resolveAppControlTarget(targetId: string): ResolvedAppControlTarget | null {
  const sandbox = sandboxTargets.find(({ host }) => host.id === targetId)?.host;
  const host = sandbox ?? useHostsStore.getState().hosts.find((entry) => entry.id === targetId);
  if (!host) {
    return null;
  }
  return { kind: "open", host, ...describeHost(host) };
}

export function resolveAppControlTab(
  tabId: string,
  kind: ResolvedAppControlTab["kind"]
): ResolvedAppControlTab | null {
  const tab = useSessionsStore.getState().tabs.find((entry) => entry.id === tabId);
  if (!tab) {
    return null;
  }
  const sandbox = tab.sandboxConversation
    ? sandboxConversationHost(tab.sandboxConversation)
    : sandboxTargets.find(({ host }) => host.id === tab.hostId)?.host;
  const host = sandbox ?? useHostsStore.getState().hosts.find((entry) => entry.id === tab.hostId);
  const described = host
    ? describeHost(host)
    : { label: tab.hostId, address: "Host details unavailable", protocol: "Unknown" };
  return {
    kind,
    tabId: tab.id,
    title: tab.title,
    hostLabel: described.label,
    hostAddress: described.address,
    hostProtocol: described.protocol,
  };
}
