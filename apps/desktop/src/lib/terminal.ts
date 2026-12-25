import { formatHostAddress } from "./utils";
import { formatHostProtocol, type HostRecord } from "../types/host";

/** The lines above the first output in the browser preview and the demo workspace. */
export function buildTerminalIntro(
  host: Pick<HostRecord, "hostname" | "label" | "port" | "protocol" | "username">,
  connected: boolean,
  {
    demoModeEnabled = false,
    unsupportedTransport = false,
  }: {
    demoModeEnabled?: boolean;
    unsupportedTransport?: boolean;
  } = {}
) {
  const protocolLabel = formatHostProtocol(host.protocol);
  const stateLine = demoModeEnabled
    ? connected
      ? `${protocolLabel} demo transport ready.`
      : `${protocolLabel} demo transport standing by.`
    : unsupportedTransport
      ? `${protocolLabel} sessions are not executable in this build yet.`
      : connected
        ? `${protocolLabel} session connected.`
        : host.protocol === "localShell"
          ? "Local shell requires the native desktop runtime."
          : "Connecting to the local SSH backend...";

  const detailLine = demoModeEnabled
    ? "Demo mode keeps commands local while the UI remains fully interactive."
    : unsupportedTransport
      ? "This protocol can be inventoried now, but its transport implementation is scheduled for a later parity slice."
      : "Session lifecycle routes through the local backend while the browser UI stays decoupled from the transport.";

  return [
    "",
    `Terminal Workspace session for ${host.label}`,
    formatHostAddress(host),
    stateLine,
    detailLine,
    "",
  ];
}

export function formatPrompt(host: Pick<HostRecord, "label" | "protocol" | "username">) {
  if (host.protocol === "localShell") {
    return `${host.label.toLowerCase().replace(/\s+/g, "-")} % `;
  }

  return `${host.username}@${host.label.toLowerCase().replace(/\s+/g, "-")} % `;
}

export function buildMockCommandResponse(
  command: string,
  host: Pick<
    HostRecord,
    "group" | "hostname" | "label" | "port" | "protocol" | "sftpRoot" | "tags" | "username"
  >
) {
  const trimmed = command.trim();

  if (!trimmed) {
    return [];
  }

  if (trimmed === "help") {
    return [
      "Available mock commands:",
      "  help    show available commands",
      "  host    show active host metadata",
      "  clear   clear the terminal viewport",
      "  status  show connection state",
    ];
  }

  if (trimmed === "host") {
    return [
      `label: ${host.label}`,
      `protocol: ${formatHostProtocol(host.protocol)}`,
      `address: ${formatHostAddress(host)}`,
      `group: ${host.group || "Ungrouped"}`,
      `tags: ${host.tags.join(", ") || "none"}`,
      `sftp root: ${host.sftpRoot || "not applicable"}`,
    ];
  }

  if (trimmed === "status") {
    return [
      "transport: mock",
      `runtime: ${formatHostProtocol(host.protocol)} demo transport active`,
      `time: ${new Date().toLocaleTimeString()}`,
    ];
  }

  return [
    `Executed locally in mock mode: ${trimmed}`,
    host.protocol === "localShell"
      ? "No native shell was opened in this surface."
      : `No remote command was sent to ${host.hostname}.`,
  ];
}

/**
 * #175: value-identity for the two object fields the terminal-owning effect
 * depends on. Exported so a test can drive the real store churn and assert these
 * stay put — the bug was invisible from the component's own behaviour.
 *
 * Environment keys are sorted so key order alone cannot fake a change. Tag ORDER
 * is deliberately preserved: buildMockCommandResponse renders tags in order, so
 * reordering them IS a change the terminal should see.
 */
export function terminalEnvironmentKey(environment: Record<string, string> | undefined) {
  return JSON.stringify(
    Object.entries(environment ?? {}).sort(([left], [right]) => left.localeCompare(right))
  );
}

export function terminalTagsKey(tags: string[]) {
  return JSON.stringify(tags);
}
