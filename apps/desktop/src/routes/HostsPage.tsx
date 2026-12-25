import { useCallback, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useHosts } from "../hooks/useHosts";
import { useListKeyboardNavigation } from "../hooks/useListKeyboardNavigation";
import { describeHostRuntime, formatEnvironmentVariables, formatHostAddress, formatRelativeTime } from "../lib/utils";
import { useAppStore } from "../store/app-store";
import { useConnectionSecretsStore } from "../store/connection-secrets-store";
import { ALL_GROUPS, createHostRecord, useHostsStore } from "../store/hosts-store";
import { deleteHostAndCascade, restoreHostDeletionLinks } from "../store/cascade-actions";
import { useIdentitiesStore } from "../store/identities-store";
import { resolveIdentityForHost } from "../lib/host-identity-resolver";
import { applyGroupSettings, groupSettingsFor, useGroupSettingsStore } from "../store/group-settings-store";
import { findKnownHostMatch } from "../lib/connections";
import { pushUndoToast } from "../lib/undo-toast";
import { useKnownHostsStore } from "../store/known-hosts-store";
import { HostEditor } from "../components/hosts/HostEditor";
import { HostFilterBar } from "../components/hosts/HostFilterBar";
import { HostGroupDialogs, type HostGroupAction } from "../components/hosts/HostGroupDialogs";
import { HostList } from "../components/hosts/HostList";
import { ImportSshCallout } from "../components/hosts/ImportSshCallout";
import { WelcomePanel } from "../components/hosts/WelcomePanel";
import { SshImportReportDialog } from "../components/hosts/SshImportReportDialog";
import { Modal } from "../components/common/Modal";
import { ConfirmDialog } from "../components/common/ConfirmDialog";
import {
  formatHostProtocol,
  hostSupportsJumpHosts,
  hostSupportsPortForwarding,
  hostSupportsSftp,
  hostSupportsTrustedKeys,
  emptyHostFormValues,
  type HostFormValues,
  type HostRecord,
} from "../types/host";
import { launchHostSession } from "../lib/launch-host-session";
import { importSshConfigText, type SshConfigImportReport } from "../lib/ssh-config-import";
import { globSshConfigFiles, readSshConfigFile } from "../lib/ssh-config-fs";

export interface QuickConnectTarget {
  username: string;
  hostname: string;
  port: string;
}

export type QuickConnectParseResult =
  | { status: "empty" }
  | { status: "invalid"; message: string }
  | { status: "needs-username"; target: QuickConnectTarget }
  | { status: "ready"; target: QuickConnectTarget };

export const QUICK_CONNECT_FORMAT_HINT =
  "Supported formats: user@host, user@host:port, or ssh user@host -p port.";

function quickConnectInvalid(message: string): QuickConnectParseResult {
  return { status: "invalid", message };
}

function isValidIpv6(value: string): boolean {
  const [address, zone, ...rest] = value.split("%");
  if (!address || rest.length > 0) {
    return false;
  }
  if (zone !== undefined && !/^[A-Za-z0-9_.-]+$/.test(zone)) {
    return false;
  }
  if (!address.includes(":")) {
    return false;
  }

  const halves = address.split("::");
  if (halves.length > 2) {
    return false;
  }

  const countGroups = (part: string) => {
    if (!part) {
      return 0;
    }
    const tokens = part.split(":");
    let groups = 0;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.includes(".")) {
        if (index !== tokens.length - 1) {
          return -1;
        }
        const octets = token.split(".");
        if (
          octets.length !== 4 ||
          octets.some(
            (octet) =>
              !/^\d{1,3}$/.test(octet) || Number(octet) > 255
          )
        ) {
          return -1;
        }
        groups += 2;
        continue;
      }
      if (!/^[0-9A-Fa-f]{1,4}$/.test(token)) {
        return -1;
      }
      groups += 1;
    }
    return groups;
  };

  const left = countGroups(halves[0] ?? "");
  const right = halves.length === 2 ? countGroups(halves[1] ?? "") : 0;
  if (left < 0 || right < 0) {
    return false;
  }
  const total = left + right;
  return halves.length === 2 ? total < 8 : total === 8;
}

function parseQuickConnectPort(raw: string): { port: string } | { error: string } {
  if (!raw) {
    return { error: "A port is required after :." };
  }
  if (!/^\d+$/.test(raw)) {
    return {
      error: `Port "${raw}" must be a whole number between 1 and 65535.`,
    };
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return { error: `Port ${raw} must be between 1 and 65535.` };
  }
  return { port: String(value) };
}

// #113/#687: quick-connect parser. Accepts the shapes a user actually types —
// `ssh user@host -p 2222`, `ssh -p 2222 user@host`, `user@host:2222`,
// `user@host`, `host:22`, `host` — and reports malformed or unsupported input
// instead of silently dropping parts of it. A bare host yields an empty
// username: quick connect never guesses a user, so the caller must refuse to
// connect until one is typed. Kept a pure module function so the connect
// handler stays declarative.
export function parseQuickConnect(raw: string): QuickConnectParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { status: "empty" };
  }

  let tokens = trimmed.split(/\s+/);
  if (tokens[0]?.toLowerCase() === "ssh") {
    tokens = tokens.slice(1);
  }
  if (tokens.length === 0) {
    return quickConnectInvalid("Enter a destination after ssh, for example user@host.");
  }

  let explicitPort: string | undefined;
  let targetToken: string | undefined;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith("-")) {
      let rawPort: string | undefined;
      if (token === "-p") {
        const next = tokens[index + 1];
        if (next === undefined || next.startsWith("-")) {
          return quickConnectInvalid("Missing a port after -p. Use -p 22.");
        }
        rawPort = next;
        index += 1;
      } else if (token.startsWith("-p") && token.length > 2) {
        rawPort = token.slice(2);
      } else {
        return quickConnectInvalid(
          `Unsupported option "${token}". Quick Connect accepts only -p for the port.`
        );
      }

      if (explicitPort !== undefined) {
        return quickConnectInvalid("Port is specified more than once. Use one -p value.");
      }
      const parsedPort = parseQuickConnectPort(rawPort);
      if ("error" in parsedPort) {
        return quickConnectInvalid(parsedPort.error);
      }
      explicitPort = parsedPort.port;
      continue;
    }

    if (targetToken !== undefined) {
      return quickConnectInvalid(
        `Unexpected argument "${token}". Enter one destination, for example user@host.`
      );
    }
    targetToken = token;
  }

  if (!targetToken) {
    return quickConnectInvalid("Enter a destination like user@host or user@host:port.");
  }

  let username = "";
  let hostPart = targetToken;
  const at = targetToken.lastIndexOf("@");
  if (at >= 0) {
    username = targetToken.slice(0, at);
    hostPart = targetToken.slice(at + 1);
  }
  if (!hostPart) {
    return quickConnectInvalid("Add a hostname after @, for example deploy@example.com.");
  }
  if (username && !/^[^\s/@\\:]+$/.test(username)) {
    return quickConnectInvalid(
      `Username "${username}" contains characters Quick Connect does not support.`
    );
  }

  let hostname = hostPart;
  let inlinePort: string | undefined;

  if (hostPart.startsWith("[")) {
    const closing = hostPart.indexOf("]");
    if (closing < 0) {
      return quickConnectInvalid(
        "Close the IPv6 address with ], for example [2001:db8::1]:22."
      );
    }
    hostname = hostPart.slice(1, closing);
    const remainder = hostPart.slice(closing + 1);
    if (remainder && !remainder.startsWith(":")) {
      return quickConnectInvalid(
        `Unexpected text "${remainder}" after the IPv6 address.`
      );
    }
    if (remainder.startsWith(":")) {
      const parsedInlinePort = parseQuickConnectPort(remainder.slice(1));
      if ("error" in parsedInlinePort) {
        return quickConnectInvalid(parsedInlinePort.error);
      }
      inlinePort = parsedInlinePort.port;
    }
  } else {
    const firstColon = hostPart.indexOf(":");
    const lastColon = hostPart.lastIndexOf(":");
    if (firstColon >= 0 && firstColon === lastColon) {
      hostname = hostPart.slice(0, firstColon);
      const parsedInlinePort = parseQuickConnectPort(hostPart.slice(firstColon + 1));
      if ("error" in parsedInlinePort) {
        return quickConnectInvalid(parsedInlinePort.error);
      }
      inlinePort = parsedInlinePort.port;
    } else if (firstColon >= 0) {
      // An unbracketed address with more than one colon is a bare IPv6
      // address; keep it whole and let -p carry the port.
      if (!isValidIpv6(hostPart)) {
        return quickConnectInvalid(
          `"${hostPart}" is not a valid IPv6 address. Use a hostname or an address like [2001:db8::1]:22.`
        );
      }
    }
  }

  if (!hostname) {
    return quickConnectInvalid("Add a hostname before the port, for example user@host:22.");
  }
  if (hostPart.startsWith("[") && !isValidIpv6(hostname)) {
    return quickConnectInvalid(
      `"${hostname}" is not a valid IPv6 address. Use an address like [2001:db8::1]:22.`
    );
  }
  if (/[\s/@\\[\]]/.test(hostname)) {
    return quickConnectInvalid(
      `Hostname "${hostname}" contains characters Quick Connect does not support.`
    );
  }
  if (inlinePort !== undefined && explicitPort !== undefined) {
    return quickConnectInvalid(
      "Port is specified twice (host:port and -p). Use one port form."
    );
  }

  const port = explicitPort ?? inlinePort ?? "22";
  const target = { username, hostname, port };
  if (!username) {
    return { status: "needs-username", target };
  }
  return { status: "ready", target };
}

export function findQuickConnectHost(
  hosts: HostRecord[],
  target: QuickConnectTarget,
  identities: Parameters<typeof resolveIdentityForHost>[1] = [],
  protocol: HostRecord["protocol"] = "ssh"
) {
  const groupSettings = useGroupSettingsStore.getState().groupSettings;
  const matches = hosts.filter((host) => {
    if (host.protocol !== protocol) {
      return false;
    }
    const effectiveHost = applyGroupSettings(
      host,
      groupSettingsFor(groupSettings, host.group)
    );
    const effectiveUsername =
      resolveIdentityForHost(host, identities)?.username?.trim() || effectiveHost.username;
    return (
      host.hostname.toLowerCase() === target.hostname.toLowerCase() &&
      host.port === Number(target.port) &&
      effectiveUsername === target.username
    );
  });
  return (
    matches.find(
      (host) => (resolveIdentityForHost(host, identities)?.authMethod ?? host.authMethod) !== "none"
    ) ?? matches[0]
  );
}

function hasUsableSshAuth(host: HostRecord) {
  const identity = resolveIdentityForHost(host, useIdentitiesStore.getState().identities);
  return (identity?.authMethod ?? host.authMethod) !== "none";
}

function quickConnectFormValues(target: QuickConnectTarget): HostFormValues {
  return {
    ...emptyHostFormValues,
    protocol: "ssh",
    label: `${target.username}@${target.hostname}`,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
  };
}

export function HostsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [groupFilter, setGroupFilter] = useState(ALL_GROUPS);
  const [groupAction, setGroupAction] = useState<HostGroupAction | null>(null);
  const [activeTag, setActiveTag] = useState("all");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [quickConnect, setQuickConnect] = useState("");
  const [quickConnectBusy, setQuickConnectBusy] = useState(false);
  const [quickConnectDraft, setQuickConnectDraft] = useState<QuickConnectTarget | null>(null);
  const [saveConfirmation, setSaveConfirmation] = useState<string | null>(null);
  const [hostPendingDelete, setHostPendingDelete] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<SshConfigImportReport | null>(null);
  const query = useAppStore((state) => state.hostSearch);
  const setQuery = useAppStore((state) => state.setHostSearch);
  const commandPaletteOpen = useAppStore((state) => state.commandPaletteOpen);
  const cheatsheetOpen = useAppStore((state) => state.cheatsheetOpen);
  const setHostSecrets = useConnectionSecretsStore((state) => state.setHostSecrets);
  const createHost = useHostsStore((state) => state.createHost);
  const updateHost = useHostsStore((state) => state.updateHost);
  const toggleFavorite = useHostsStore((state) => state.toggleFavorite);
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const removeKnownHost = useKnownHostsStore((state) => state.removeKnownHost);
  const { activeGroup, allHosts, filteredHosts, groups, hasUngrouped, tags } = useHosts({
    activeGroup: groupFilter,
    activeTag,
    favoritesOnly,
  });
  if (groupFilter !== activeGroup) {
    // The group is gone. Forget it, so that a new group of that name does not filter the list.
    setGroupFilter(activeGroup);
  }

  const editingHostId = searchParams.get("edit");
  const focusedHostId = searchParams.get("focus");
  const detailsHostId = searchParams.get("details");
  const creatingHost = searchParams.get("new") === "1";
  const editingHost = allHosts.find((host) => host.id === editingHostId);
  const selectedHost =
    filteredHosts.find((host) => host.id === focusedHostId);
  const detailsHost = allHosts.find((host) => host.id === detailsHostId);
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
    setGroupFilter(ALL_GROUPS);
    setActiveTag("all");
    setFavoritesOnly(false);
    setQuery("");
    updateParams({ focus: null, details: null });
  };

  // #113/#686/#687: quick-connect. Parse the typed target, reuse a matching
  // saved host instead of creating duplicates, and only save a new host after
  // its host key is trusted. With demo mode off a new target opens the host
  // editor so the user can pick a real SSH sign-in method.
  const quickConnectParse = parseQuickConnect(quickConnect);
  const quickConnectTarget =
    quickConnectParse.status === "ready" ? quickConnectParse.target : null;
  // A parseable target without a username is still not connectable — the
  // parser no longer assumes "root", so the UI blocks and explains instead.
  const quickConnectNeedsUsername = quickConnectParse.status === "needs-username";
  const quickConnectNeedsUsernameTarget =
    quickConnectParse.status === "needs-username" ? quickConnectParse.target : null;
  const quickConnectError =
    quickConnectParse.status === "invalid" ? quickConnectParse.message : null;
  const quickConnectDescribedBy = [
    "quick-connect-format",
    quickConnectError ? "quick-connect-error" : null,
    quickConnectNeedsUsername ? "quick-connect-username-hint" : null,
  ]
    .filter(Boolean)
    .join(" ");

  const handleQuickConnect = async () => {
    if (quickConnectBusy || !quickConnectTarget) {
      return;
    }

    const currentHosts = useHostsStore.getState().hosts;
    const identities = useIdentitiesStore.getState().identities;
    const existingHost = findQuickConnectHost(currentHosts, quickConnectTarget, identities);
    const demoMode = useAppStore.getState().demoModeEnabled;

    if (existingHost && !demoMode && !hasUsableSshAuth(existingHost)) {
      // A saved host from an older quick-connect build may have no sign-in
      // method. Take the user straight to the editor that fixes it.
      updateParams({ edit: existingHost.id, new: null });
      return;
    }

    if (!existingHost && !demoMode) {
      // Ask for a real authentication choice before saving or connecting.
      setQuickConnectDraft(quickConnectTarget);
      return;
    }

    setQuickConnectBusy(true);
    try {
      const result = existingHost
        ? await launchHostSession(existingHost)
        : await launchHostSession(
            createHostRecord(quickConnectFormValues(quickConnectTarget)),
            {
              persistHost: () => {
                const existing = findQuickConnectHost(
                  useHostsStore.getState().hosts,
                  quickConnectTarget,
                  useIdentitiesStore.getState().identities
                );
                if (existing) {
                  return existing;
                }
                const hostId = createHost(quickConnectFormValues(quickConnectTarget));
                const created = useHostsStore
                  .getState()
                  .hosts.find((entry) => entry.id === hostId);
                if (!created) {
                  throw new Error("Could not save the quick-connect host.");
                }
                return created;
              },
            }
          );

      if (!result.ok || !result.tabId) {
        if (result.errorMessage) {
          console.warn(`[quick-connect] ${result.errorMessage}`);
        }
        return;
      }

      setQuickConnect("");
      navigate(`/sessions?tabId=${result.tabId}`);
    } finally {
      setQuickConnectBusy(false);
    }
  };

  const handleQuickConnectDraftSave = async (values: HostFormValues) => {
    if (quickConnectBusy) {
      return;
    }
    setQuickConnectBusy(true);
    const draftHost = createHostRecord(values);
    const target = {
      username: values.username.trim(),
      hostname: values.hostname.trim(),
      port: String(Number(values.port)),
    };
    try {
      // The person may have edited the draft target onto a host that is
      // already saved. Never overwrite that record from a draft form: its
      // group, tags, note, jump host, environment, trust policy, SFTP root,
      // favorite flag and identity binding are not the draft's to replace.
      const existingHost = findQuickConnectHost(
        useHostsStore.getState().hosts,
        target,
        useIdentitiesStore.getState().identities,
        values.protocol
      );
      if (existingHost) {
        setQuickConnectDraft(null);
        if (!hasUsableSshAuth(existingHost)) {
          // The draft's sign-in details belong to this host; the editor is
          // the surface that can apply them without losing the rest.
          updateParams({ edit: existingHost.id, new: null });
          return;
        }
        const reused = await launchHostSession(existingHost);
        if (!reused.ok || !reused.tabId) {
          if (reused.errorMessage) {
            console.warn(`[quick-connect] ${reused.errorMessage}`);
          }
          return;
        }
        setQuickConnect("");
        navigate(`/sessions?tabId=${reused.tabId}`);
        return;
      }

      const result = await launchHostSession(draftHost, {
        persistHost: async () => {
          // Re-check: a matching host can appear while the host key is being
          // trusted. It is returned unchanged rather than updated.
          const existing = findQuickConnectHost(
            useHostsStore.getState().hosts,
            target,
            useIdentitiesStore.getState().identities,
            values.protocol
          );
          if (existing) {
            return existing;
          }
          const hostId = createHost(values);
          setHostSecrets(hostId, {
            password: values.password,
            passphrase: values.passphrase,
          });
          const saved = useHostsStore
            .getState()
            .hosts.find((entry) => entry.id === hostId);
          if (!saved) {
            throw new Error("Could not save the quick-connect host.");
          }
          setSaveConfirmation(`Host "${values.label}" created.`);
          return saved;
        },
      });
      if (!result.ok || !result.tabId) {
        if (result.errorMessage) {
          console.warn(`[quick-connect] ${result.errorMessage}`);
        }
        // Keep the prefilled editor open so a rejected or failed host key
        // does not discard the sign-in details the person just entered.
        return;
      }
      setQuickConnectDraft(null);
      setQuickConnect("");
      navigate(`/sessions?tabId=${result.tabId}`);
    } finally {
      setQuickConnectBusy(false);
    }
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
    Boolean(detailsHost) ||
    hostPendingDelete !== null ||
    groupAction !== null ||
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

  const renderHostDetails = (host: NonNullable<typeof detailsHost>) => {
      const trustedKnownHost = hostSupportsTrustedKeys(host.protocol)
        ? findKnownHostMatch(knownHosts, host)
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
  };

  return (
    <>
      <section className="flex h-full min-h-0 flex-col gap-2.5">
        {/* #113: first-class quick-connect at the top of the Hosts view. */}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleQuickConnect();
          }}
          className="flex items-center gap-2 rounded-control border border-slate-700 bg-slate-950/35 px-2 py-1.5"
        >
          <span aria-hidden="true" className="shrink-0 font-mono text-[13px] text-slate-500">
            ssh
          </span>
          <input
            value={quickConnect}
            onChange={(event) => setQuickConnect(event.target.value)}
            placeholder="user@host -p 22"
            aria-label="Quick connect"
            aria-invalid={quickConnectError ? true : undefined}
            aria-describedby={quickConnectDescribedBy}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            className="min-w-0 flex-1 bg-transparent font-mono text-[13px] text-slate-100 outline-none placeholder:text-slate-500"
          />
          <button
            type="submit"
            disabled={quickConnectBusy || !quickConnectTarget}
            className="tw-workspace-action tw-workspace-action-primary shrink-0"
          >
            {quickConnectBusy ? "Connecting…" : "Connect"}
          </button>
        </form>
        <p id="quick-connect-format" className="text-xs text-slate-500">
          {QUICK_CONNECT_FORMAT_HINT}
        </p>
        {quickConnectError ? (
          <p id="quick-connect-error" role="alert" className="text-xs text-rose-200">
            {quickConnectError}
          </p>
        ) : null}
        {quickConnectNeedsUsername ? (
          <p id="quick-connect-username-hint" className="text-xs text-amber-300">
            Add a username before connecting — quick connect assumes no default user
            (for example deploy@{quickConnectNeedsUsernameTarget?.hostname}).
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
              hasUngrouped={hasUngrouped}
              query={query}
              onQueryChange={setQuery}
              tags={tags}
              activeGroup={activeGroup}
              activeTag={activeTag}
              favoritesOnly={favoritesOnly}
              total={allHosts.length}
              shown={filteredHosts.length}
              onGroupChange={setGroupFilter}
              onRenameGroup={(group) => setGroupAction({ kind: "rename", group })}
              onRemoveGroup={(group) => setGroupAction({ kind: "remove", group })}
              onTagChange={setActiveTag}
              onFavoritesToggle={() => setFavoritesOnly((current) => !current)}
              onAddHost={() => updateParams({ new: "1", edit: null })}
              onImportSshConfig={openImportSshConfig}
              onResetFilters={resetFilters}
            />
            <div className="tw-host-import-tip">
              <ImportSshCallout onImport={openImportSshConfig} />
            </div>

            <div className="min-h-0 flex-1">
              <HostList
                hosts={filteredHosts}
                selectedHostId={selectedHost?.id}
                onSelect={(hostId) => updateParams({ details: hostId })}
                onConnect={launchSession}
                onEdit={(hostId) => updateParams({ edit: hostId, new: null, focus: hostId })}
                onDelete={setHostPendingDelete}
                onToggleFavorite={toggleFavorite}
                onCreateHost={() => updateParams({ new: "1", edit: null })}
              />
            </div>
          </>
        )}
      </section>

      <Modal
        open={Boolean(detailsHost)}
        title={detailsHost?.label ?? "Host details"}
        description={detailsHost && formatHostAddress(detailsHost)}
        onClose={() => updateParams({ details: null })}
      >
        {detailsHost && renderHostDetails(detailsHost)}
      </Modal>

      <HostEditor
        key={
          editingHost?.id ??
          (quickConnectDraft
            ? `quick-connect-${quickConnectDraft.username}-${quickConnectDraft.hostname}-${quickConnectDraft.port}`
            : creatingHost
              ? "new"
              : "closed")
        }
        open={creatingHost || Boolean(editingHost) || quickConnectDraft !== null}
        host={editingHost}
        initialValues={
          quickConnectDraft ? quickConnectFormValues(quickConnectDraft) : undefined
        }
        requireCredentials={quickConnectDraft !== null}
        busy={quickConnectDraft !== null && quickConnectBusy}
        onClose={() => {
          if (quickConnectDraft) {
            setQuickConnectDraft(null);
            return;
          }
          updateParams({ new: null, edit: null });
        }}
        onSave={(values) => {
          if (quickConnectDraft) {
            void handleQuickConnectDraftSave(values);
            return;
          }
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

      <HostGroupDialogs
        action={groupAction}
        onClose={() => setGroupAction(null)}
        onRenamed={setGroupFilter}
        onRemoved={() => setGroupFilter(ALL_GROUPS)}
      />

      <SshImportReportDialog report={importReport} onClose={() => setImportReport(null)} />
    </>
  );
}
