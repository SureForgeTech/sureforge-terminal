import type { SandboxConversation } from "../../lib/sandbox-conversations";
import { describeSandboxWorkspace } from "../../lib/sandbox-workspace";
import { formatRelativeTime } from "../../lib/utils";
import { useSandboxSessionsStore } from "../../store/sandbox-sessions-store";

function useSandboxWorkspace(conversation: SandboxConversation | undefined) {
  const answer = useSandboxSessionsStore();
  return { answer, workspace: describeSandboxWorkspace(conversation, answer) };
}

/** One line for the pane header. */
export function SandboxWorkspaceLine({ conversation }: { conversation?: SandboxConversation }) {
  const { workspace } = useSandboxWorkspace(conversation);
  if (workspace.state === "unknown") {
    return <span title={workspace.reason}>SureForge Sandbox · workspace unknown</span>;
  }
  if (workspace.state === "mismatch") {
    return <span className="text-amber-200">Folder changed to {workspace.directory}</span>;
  }
  const place = [workspace.repository ?? workspace.directory, workspace.branch].filter(Boolean).join(" · ");
  return (
    <span title={workspace.directory}>
      {place}
      {workspace.state === "stale" ? " · out of date" : ""}
    </span>
  );
}

const provider = {
  "sandbox-session": "OpenCode",
  "sandbox-open": "OpenCode",
  "sandbox-cursor": "Cursor",
  "sandbox-cursor-login": "Cursor",
  "sandbox-check": undefined,
} as const;

/** The full list for the details panel. Anything unconfirmed says so. */
export function SandboxWorkspaceDetails({
  conversation,
  protocol,
}: {
  conversation?: SandboxConversation;
  protocol: keyof typeof provider;
}) {
  const { answer, workspace } = useSandboxWorkspace(conversation);
  const agent = provider[protocol];
  if (!agent) return null;
  const known = workspace.state === "confirmed" || workspace.state === "stale" ? workspace : undefined;
  const version = known?.opencodeVersion;
  const rows = [
    ["Agent", `${agent}${version ? ` ${version}` : " · version unknown"}`],
    ["Repository", known?.repository ?? "Unknown"],
    ["Branch", known?.branch ?? "Unknown"],
    ["Folder", workspace.state === "unknown" ? "Unknown" : workspace.directory],
  ];

  return (
    <section aria-label="Sandbox workspace" className="mt-2 text-xs text-slate-300">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {rows.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="text-slate-400">{name}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {workspace.state === "unknown" ? <p className="mt-1 text-slate-400">{workspace.reason}</p> : null}
      {workspace.state === "mismatch" ? (
        <p role="status" className="mt-1 text-amber-200">
          This tab was opened for {conversation?.directory}, but the conversation now reports another folder.
        </p>
      ) : null}
      {known ? (
        <p className="mt-1 text-slate-400">
          {workspace.state === "stale" ? "Out of date. Last reported" : "Reported"} by Sandbox{" "}
          {formatRelativeTime(answer.checkedAt)}.
        </p>
      ) : null}
    </section>
  );
}
