import { ALL_GROUPS } from "../../store/hosts-store";

/** The group picker, for putting focus back on it. */
export const HOST_GROUP_FILTER_ID = "host-group-filter";

interface HostFilterBarProps {
  groups: string[];
  /** Some hosts have no group; the filter offers them as "No group". */
  hasUngrouped: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  tags: string[];
  activeGroup: string;
  activeTag: string;
  favoritesOnly: boolean;
  /** Total hosts in the inventory. */
  total: number;
  /** Hosts visible after filters — equals `total` when nothing is filtered. */
  shown: number;
  onGroupChange: (value: string) => void;
  onTagChange: (value: string) => void;
  onFavoritesToggle: () => void;
  /** Offered while one group is shown. */
  onRenameGroup: (group: string) => void;
  onRemoveGroup: (group: string) => void;
  onAddHost: () => void;
  onImportSshConfig: () => void;
  onResetFilters: () => void;
}

const selectClass =
  "max-w-40 truncate rounded-control border border-slate-700 bg-slate-950/70 px-2.5 py-1.5 text-[13px] text-slate-200 outline-none transition focus:border-blue-300/70 focus:ring-2 focus:ring-blue-300/20";

export function HostFilterBar({
  groups,
  hasUngrouped,
  query,
  onQueryChange,
  tags,
  activeGroup,
  activeTag,
  favoritesOnly,
  total,
  shown,
  onGroupChange,
  onTagChange,
  onFavoritesToggle,
  onRenameGroup,
  onRemoveGroup,
  onAddHost,
  onImportSshConfig,
  onResetFilters,
}: HostFilterBarProps) {
  const summary =
    shown === total ? `${total} host${total === 1 ? "" : "s"}` : `${shown} of ${total} hosts`;

  return (
    <section
      aria-label="Host toolbar"
      className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-slate-700 px-2 py-1.5"
    >
      <input
        type="search"
        aria-label="Search hosts"
        placeholder="Search hosts"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        className="min-w-32 flex-1 rounded-control border border-slate-700 bg-slate-950/70 px-2.5 py-1.5 text-[13px] text-slate-100"
      />
      <span className="shrink-0 text-[12px] tabular-nums text-slate-500">{summary}</span>
      <span aria-hidden="true" className="hidden h-4 w-px bg-slate-800 sm:block" />

      <select
        id={HOST_GROUP_FILTER_ID}
        aria-label="Filter by group"
        value={activeGroup}
        onChange={(event) => onGroupChange(event.target.value)}
        className={selectClass}
      >
        <option value={ALL_GROUPS}>All groups</option>
        {groups.map((group) => (
          <option key={group} value={group}>
            {group}
          </option>
        ))}
        {hasUngrouped ? <option value="">No group</option> : null}
      </select>
      {activeGroup && activeGroup !== ALL_GROUPS ? (
        <>
          <button
            type="button"
            onClick={(event) => {
              // Focus comes back here when the dialog closes (#689).
              event.currentTarget.focus();
              onRenameGroup(activeGroup);
            }}
            className="tw-workspace-action"
          >
            Rename group
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.focus();
              onRemoveGroup(activeGroup);
            }}
            className="tw-workspace-action"
          >
            Remove group
          </button>
        </>
      ) : null}
      <select
        aria-label="Filter by tag"
        value={activeTag}
        onChange={(event) => onTagChange(event.target.value)}
        className={selectClass}
      >
        <option value="all">All tags</option>
        {tags.map((tag) => (
          <option key={tag} value={tag}>
            {tag}
          </option>
        ))}
      </select>
      <button
        type="button"
        onClick={onFavoritesToggle}
        aria-pressed={favoritesOnly}
        className={`rounded-lg border px-2.5 py-1.5 text-[13px] font-medium transition ${
          favoritesOnly
            ? "border-blue-300/50 bg-blue-300/10 text-blue-100"
            : "border-slate-700 bg-slate-950/60 text-slate-300 hover:border-slate-500 hover:text-white"
        }`}
      >
        Favorites only
      </button>

      <div className="ml-auto flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onResetFilters}
          className="rounded-control border border-slate-700 px-3 py-1.5 text-[13px] text-slate-200 transition hover:border-slate-500 hover:text-white"
        >
          Reset filters
        </button>
        <button
          type="button"
          onClick={onImportSshConfig}
          className="rounded-control border border-slate-700 px-3 py-1.5 text-[13px] font-medium text-slate-200 transition hover:border-slate-500 hover:text-white"
        >
          Import SSH config
        </button>
        <button
          type="button"
          onClick={(event) => {
            // Keep the trigger focused so the editor can return focus here
            // when it closes (macOS does not focus a button on click, #689).
            event.currentTarget.focus();
            onAddHost();
          }}
          className="tw-workspace-action tw-workspace-action-primary"
        >
          Add host
        </button>
      </div>
    </section>
  );
}
