import {
  deriveHostConnectionStatus,
  statusDotAriaLabel,
  statusDotClass,
} from "../../lib/host-status";
import { useHostLaunchPending } from "../../lib/launch-host-session";
import { cn, formatHostAddress } from "../../lib/utils";
import { useSessionsStore } from "../../store/sessions-store";
import type { HostRecord } from "../../types/host";
import { EmptyState } from "../common/EmptyState";

// UX-3: row-level connect button needs its own component so the pending
// hook runs once per row, not inside the list's render map.
function HostOpenButton({ hostId, onConnect }: { hostId: string; onConnect: (hostId: string) => void }) {
  const launchPending = useHostLaunchPending(hostId);

  return (
    <button
      type="button"
      onClick={() => onConnect(hostId)}
      disabled={launchPending}
      aria-busy={launchPending}
      className="tw-workspace-action min-w-20 disabled:cursor-wait"
    >
      {launchPending ? "Opening…" : "Open"}
    </button>
  );
}

interface HostListProps {
  hosts: HostRecord[];
  selectedHostId?: string;
  onSelect: (hostId: string) => void;
  onConnect: (hostId: string) => void;
  onEdit: (hostId: string) => void;
  onDelete: (hostId: string) => void;
  onToggleFavorite: (hostId: string) => void;
  onCreateHost: () => void;
}

export function HostList({
  hosts,
  selectedHostId,
  onSelect,
  onConnect,
  onEdit,
  onDelete,
  onToggleFavorite,
  onCreateHost,
}: HostListProps) {
  // T07: per-host connection status dot. Subscribe to the pane map so
  // dot colors re-render in real time when a session moves through
  // connecting → connected → disconnected.
  const sessionPanes = useSessionsStore((state) => state.panes);
  if (!hosts.length) {
    return (
      <EmptyState
        title="No hosts match the active filters"
        description="Clear the search, relax the tag or group filter, or create a new host to keep moving."
        action={
          <button
            type="button"
            onClick={(event) => {
              // Keep the trigger focused so the editor can return focus here
              // when it closes (macOS does not focus a button on click, #689).
              event.currentTarget.focus();
              onCreateHost();
            }}
            className="tw-workspace-action tw-workspace-action-primary"
          >
            Add host
          </button>
        }
      />
    );
  }

  return (
    <ul aria-label="Host inventory" className="tw-host-inventory h-full min-h-0 overflow-auto rounded-control border border-slate-700/80">
      {hosts.map((host) => {
        const selected = host.id === selectedHostId;
        const status = deriveHostConnectionStatus(host.id, sessionPanes);
        const address = formatHostAddress(host);

        return (
          <li
            key={host.id}
            className={cn("tw-host-row", selected && "tw-host-selected")}
          >
            <button
              type="button"
              onClick={() => onToggleFavorite(host.id)}
              aria-label={`Favorite ${host.label}`}
              aria-pressed={host.favorite}
              className={cn(
                "h-8 w-8 shrink-0 rounded-control text-sm hover:bg-slate-800/60",
                host.favorite ? "text-amber-300" : "text-slate-400"
              )}
            >
              <span aria-hidden="true">{host.favorite ? "★" : "☆"}</span>
            </button>
            <button
              type="button"
              onClick={() => onSelect(host.id)}
              aria-haspopup="dialog"
              className="flex min-w-0 flex-1 items-center gap-2 rounded-control text-left"
            >
              <span
                aria-label={statusDotAriaLabel(status)}
                role="img"
                data-testid="host-status-dot"
                data-status={status}
                className={cn("h-1.5 w-1.5 shrink-0 rounded-full", statusDotClass(status))}
              />
              <span className="min-w-0">
                <span title={host.label} className="block truncate text-[13px] font-semibold text-slate-100">
                  {host.label}
                </span>
                <span title={address} className="block truncate font-mono text-xs text-slate-400">
                  {address}
                </span>
              </span>
            </button>
            <span title={host.group} className="tw-host-group truncate text-xs text-slate-400">
              {host.group}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <HostOpenButton hostId={host.id} onConnect={onConnect} />
              <button type="button" onClick={() => onEdit(host.id)} className="tw-workspace-action">
                Edit
              </button>
              <button
                type="button"
                onClick={() => onDelete(host.id)}
                aria-label={`Delete ${host.label}`}
                className="tw-workspace-action hover:enabled:bg-rose-950 hover:enabled:text-rose-100"
              >
                Delete
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
