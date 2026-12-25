import { useAppStore } from "../store/app-store";
import {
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
  // A group exists only while a host is in it. When its last host moves away,
  // show every host rather than an empty list.
  const activeGroup = groups.includes(filters.activeGroup) ? filters.activeGroup : "all";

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
    tags: collectHostTags(hosts),
  };
}
