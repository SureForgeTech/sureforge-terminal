import { useMemo, useState } from "react";
import { buildHostSearchText, formatHostAddress } from "../../lib/utils";
import type { HostRecord } from "../../types/host";
import { SearchInput } from "../common/SearchInput";

interface QuickConnectPanelProps {
  hosts: HostRecord[];
  onConnect: (host: HostRecord) => void;
  onNewTab: (host: HostRecord) => void;
}

export function QuickConnectPanel({ hosts, onConnect, onNewTab }: QuickConnectPanelProps) {
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const matchingHosts = useMemo(
    () =>
      normalizedQuery
        ? hosts.filter((host) => buildHostSearchText(host).includes(normalizedQuery))
        : hosts,
    [hosts, normalizedQuery]
  );
  const limit = normalizedQuery ? 8 : 6;
  const visibleHosts = matchingHosts.slice(0, limit);
  const hasMore = matchingHosts.length > visibleHosts.length;
  const resultSummary =
    matchingHosts.length === 0
      ? normalizedQuery
        ? "No matching hosts"
        : "No saved hosts"
      : hasMore
        ? `Showing ${visibleHosts.length} of ${matchingHosts.length} hosts`
        : `${matchingHosts.length} host${matchingHosts.length === 1 ? "" : "s"}`;

  return (
    <div className="mt-2.5 rounded-[16px] border border-slate-800 bg-slate-900/60 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="text-[10px] uppercase tracking-[0.16em] text-slate-500">Quick connect</p>
        <p className="text-[10px] text-slate-600">Reuse or new tab</p>
      </div>
      <SearchInput
        ariaLabel="Search hosts to connect"
        clearButtonLabel="Clear host search"
        value={query}
        onChange={setQuery}
        placeholder="Search hosts to connect"
        className="mt-2"
      />
      <p role="status" aria-live="polite" className="mt-2 text-[11px] text-slate-400">
        {resultSummary}
      </p>
      {hasMore ? (
        <p className="mt-0.5 text-[10px] text-slate-500">Refine your search to see other hosts.</p>
      ) : null}
      <div className="mt-2 space-y-1.5">
        {visibleHosts.length ? (
          visibleHosts.map((host) => (
            <div
              key={host.id}
              className="flex items-center gap-1.5 rounded-[14px] border border-slate-800 bg-slate-950/60 px-2 py-1.5"
            >
              <button
                type="button"
                aria-label={`Connect to ${host.label}`}
                title={`Connect to ${host.label} (${formatHostAddress(host)})`}
                onClick={() => onConnect(host)}
                className="min-w-0 flex-1 text-left transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/70"
              >
                <span className="block truncate text-[13px] font-medium text-slate-100">
                  {host.label}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-slate-500">
                  {formatHostAddress(host)}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Open ${host.label} in new tab`}
                onClick={() => onNewTab(host)}
                className="rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-200 transition hover:border-slate-500 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300/70"
              >
                New
              </button>
            </div>
          ))
        ) : normalizedQuery ? (
          <div className="rounded-[14px] border border-dashed border-slate-800 px-2.5 py-2 text-[11px] text-slate-400">
            <p>Try a different host name, address, group, or tag, or use Clear in the search field.</p>
          </div>
        ) : (
          <p className="rounded-[14px] border border-dashed border-slate-800 px-2.5 py-2 text-[11px] text-slate-500">
            Add a host from the Hosts page to connect here.
          </p>
        )}
      </div>
    </div>
  );
}
