import { useAppStore } from "../store/app-store";
import {
  ALL_GROUPS,
  applyHostFilters,
  collectHostGroups,
  collectHostTags,
  useHostsStore,
} from "../store/hosts-store";

interface ActiveHostFilters {
  activeGroup: string;
  activeTag: string;
  favoritesOnly: boolean;
}

export function useHosts(filters: ActiveHostFilters) {
  const hosts = useHostsStore((state) => state.hosts);
  const query = useAppStore((state) => state.hostSearch);
  const groups = collectHostGroups(hosts);
  // Hosts without a group are a choice of their own, under the empty name.
  const hasUngrouped = groups.length > 0 && hosts.some((host) => !host.group);
  // A group exists only while a host is in it. When its last host moves away,
  // show every host rather than an empty list.
  const activeGroup =
    groups.includes(filters.activeGroup) || (filters.activeGroup === "" && hasUngrouped)
      ? filters.activeGroup
      : ALL_GROUPS;

  return {
    activeGroup,
    allHosts: hosts,
    filteredHosts: applyHostFilters(hosts, {
      query,
      activeGroup,
      activeTag: filters.activeTag,
      favoritesOnly: filters.favoritesOnly,
    }).sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id)),
    groups,
    hasUngrouped,
    tags: collectHostTags(hosts),
  };
}
