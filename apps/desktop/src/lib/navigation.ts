interface NavigationItem {
  path: string;
  label: string;
  description: string;
}

export const navigationItems: NavigationItem[] = [
  {
    path: "/hosts",
    label: "Hosts",
    description: "Inventory, trust, and launch.",
  },
  {
    path: "/sessions",
    label: "Sessions",
    description: "Terminal tabs, panes, and restore.",
  },
  {
    path: "/snippets",
    label: "Snippets",
    description: "Saved commands and broadcast runs.",
  },
  {
    path: "/keys",
    label: "Keys",
    description: "SSH identities, keygen, and trust.",
  },
  {
    path: "/runbooks",
    label: "Runbooks",
    description: "Ordered command steps, run one at a time.",
  },
  {
    path: "/transfers",
    label: "Transfers",
    description: "Remote files and transfer queue.",
  },
  {
    path: "/tunnels",
    label: "Tunnels",
    description: "Active port forwards across sessions.",
  },
  {
    path: "/settings",
    label: "Settings",
    description: "Preferences, appearance, and backup.",
  },
];
