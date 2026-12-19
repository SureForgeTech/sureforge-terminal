import { afterEach, describe, expect, it } from "vitest";
import { useGroupSettingsStore } from "./group-settings-store";
import { createLocalShellHostRecord, defaultHostKeyPolicy, defaultHostProtocol, emptyHostFormValues, LOCAL_SHELL_HOST_ID, sampleHosts } from "../types/host";
import {
  applyHostFilters,
  createHostRecord,
  deleteHostFromCollection,
  restoreKeyBindingsInCollection,
  snapshotKeyBindings,
  sortHostCollection,
  toggleHostFavoriteInCollection,
  upsertHostCollection,
  useHostsStore,
} from "./hosts-store";

const initialHostsState = useHostsStore.getState();

afterEach(() => {
  useHostsStore.setState(initialHostsState);
});

it("creates a local shell without reusing or altering a host with the reserved ID", () => {
  const networkHost = { ...sampleHosts[0], id: LOCAL_SHELL_HOST_ID };
  const customLocalShell = {
    ...createLocalShellHostRecord(),
    id: `${LOCAL_SHELL_HOST_ID}-2`,
    environment: { SHELL_PROFILE: "custom" },
  };
  useHostsStore.setState({ hosts: [networkHost, customLocalShell] });

  const newHost = useHostsStore.getState().ensureLocalShellHost();
  expect(newHost.protocol).toBe("localShell");
  expect(newHost.id).toBe(`${LOCAL_SHELL_HOST_ID}-3`);
  expect(newHost.environment).toEqual(createLocalShellHostRecord().environment);
  expect(useHostsStore.getState().hosts).toContainEqual(networkHost);
  expect(useHostsStore.getState().hosts).toContainEqual(customLocalShell);
  expect(useHostsStore.getState().ensureLocalShellHost().id).toBe(newHost.id);
});

it("keeps group startup settings out of the default local shell", () => {
  const profile = createLocalShellHostRecord();
  const initialGroups = useGroupSettingsStore.getState().groupSettings;
  try {
    useGroupSettingsStore.getState().setGroupSettings(profile.group, { environment: { SHELL_PROFILE: "group" } });
    useHostsStore.setState({ hosts: [profile] });

    const newHost = useHostsStore.getState().ensureLocalShellHost();
    expect(newHost.group).toBe("");
    expect(newHost.id).not.toBe(profile.id);
    expect(useHostsStore.getState().hosts).toContainEqual(profile);
  } finally {
    useGroupSettingsStore.setState({ groupSettings: initialGroups });
  }
});

describe("hosts store helpers", () => {
  it("creates and updates host records", () => {
    const draft = {
      ...emptyHostFormValues,
      label: "Docs Box",
      hostname: "docs.internal",
      username: "writer",
      agentForwarding: true,
      environment: "APP_ENV=staging\nFEATURE_FLAG=true",
      tags: "docs, favorite, staging",
      group: "Acme / Docs",
    };

    const created = createHostRecord(draft);
    expect(created.label).toBe("Docs Box");
    expect(created.protocol).toBe("ssh");
    expect(created.tags).toEqual(["docs", "staging"]);
    expect(created.hostKeyPolicy).toBe(defaultHostKeyPolicy);
    expect(created.agentForwarding).toBe(true);
    expect(created.environment).toEqual({
      APP_ENV: "staging",
      FEATURE_FLAG: "true",
    });

    const updatedHosts = upsertHostCollection(sampleHosts, draft, sampleHosts[1].id);
    expect(updatedHosts.find((host) => host.id === sampleHosts[1].id)?.label).toBe("Docs Box");
  });

  it("leaves the SFTP root empty when the group supplies one", () => {
    // The group's root is a default, so the host inherits it at connect
    // time instead of carrying a root it never chose. Without a group the
    // host keeps the old default.
    useGroupSettingsStore.getState().setGroupSettings("Acme / Production", {
      sftpRoot: "/srv/app",
    });

    const created = createHostRecord({
      ...emptyHostFormValues,
      label: "Grouped host",
      hostname: "box.internal",
      username: "ops",
      group: "Acme / Production",
      sftpRoot: "",
    });

    expect(created.sftpRoot).toBe("");

    useGroupSettingsStore.getState().clearGroupSettings("Acme / Production");
  });

  it("finds the group's root when the group is written with spaces around it", () => {
    // The group is trimmed when the host is saved, so the settings are
    // looked up with the trimmed name.
    useGroupSettingsStore.getState().setGroupSettings("Acme / Production", {
      sftpRoot: "/srv/app",
    });

    const created = createHostRecord({
      ...emptyHostFormValues,
      label: "Grouped host",
      hostname: "box.internal",
      username: "ops",
      group: "  Acme / Production  ",
      sftpRoot: "",
    });

    expect(created.group).toBe("Acme / Production");
    expect(created.sftpRoot).toBe("");

    useGroupSettingsStore.getState().clearGroupSettings("Acme / Production");
  });

  it("keeps the default SFTP root when no group supplies one", () => {
    const created = createHostRecord({
      ...emptyHostFormValues,
      label: "Ungrouped host",
      hostname: "box.internal",
      username: "ops",
      sftpRoot: "",
    });

    expect(created.sftpRoot).toBe("/home");
  });

  it("propagates form-supplied identityId onto the host record (P2-DM1)", () => {
    const draft = {
      ...emptyHostFormValues,
      label: "Bound to identity",
      hostname: "bound.example.com",
      identityId: "identity-deploy",
    };
    const created = createHostRecord(draft);
    expect(created.identityId).toBe("identity-deploy");
  });

  it("preserves existing identityId when the form omits one (P2-DM1)", () => {
    const existing = sampleHosts[0]; // sample host pre-stamped with identityId
    expect(existing.identityId).toBeTruthy();
    const draft = {
      ...emptyHostFormValues,
      label: existing.label,
      hostname: existing.hostname,
      identityId: "", // empty means "not set in this form submission"
    };
    const created = createHostRecord(draft, existing);
    expect(created.identityId).toBe(existing.identityId);
  });

  it("trims whitespace identityId and preserves the existing binding (P2-DM1)", () => {
    const existing = sampleHosts[0];
    const draft = {
      ...emptyHostFormValues,
      label: existing.label,
      hostname: existing.hostname,
      identityId: "    ",
    };
    const created = createHostRecord(draft, existing);
    expect(created.identityId).toBe(existing.identityId);
  });

  it("filters hosts by query, favorites, groups, and tags", () => {
    const results = applyHostFilters(sampleHosts, {
      query: "router",
      activeGroup: "Network / Edge",
      activeTag: "router",
      favoritesOnly: false,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.label).toBe("Edge Router 07");

    const favoriteOnly = applyHostFilters(sampleHosts, {
      query: "",
      activeGroup: "all",
      activeTag: "all",
      favoritesOnly: true,
    });

    expect(favoriteOnly).toHaveLength(1);
    expect(favoriteOnly[0]?.favorite).toBe(true);
  });

  it("toggles favorites and deletes hosts", () => {
    const toggled = toggleHostFavoriteInCollection(sampleHosts, sampleHosts[1].id);
    expect(toggled.find((host) => host.id === sampleHosts[1].id)?.favorite).toBe(true);

    const deleted = deleteHostFromCollection(sampleHosts, sampleHosts[0].id);
    expect(deleted).toHaveLength(sampleHosts.length - 1);
    expect(deleted.some((host) => host.id === sampleHosts[0].id)).toBe(false);
  });

  it("normalizes older hosts without an explicit host key policy", () => {
    const normalized = sortHostCollection([
      {
        ...sampleHosts[0],
        tags: [...sampleHosts[0].tags, "favorite"],
        password: "secret",
        passphrase: "secret",
        agentForwarding: undefined,
        environment: undefined,
        hostKeyPolicy: undefined,
      } as unknown as (typeof sampleHosts)[number],
    ]);

    expect(normalized[0]?.hostKeyPolicy).toBe(defaultHostKeyPolicy);
    expect(normalized[0]?.protocol).toBe(defaultHostProtocol);
    expect(normalized[0]?.agentForwarding).toBe(false);
    expect(normalized[0]?.environment).toEqual({});
    expect(normalized[0]?.tags).not.toContain("favorite");
    expect("password" in (normalized[0] ?? {})).toBe(false);
    expect("passphrase" in (normalized[0] ?? {})).toBe(false);
  });

  it("normalizes local shell entries without ssh-only fields", () => {
    const created = createHostRecord({
      ...emptyHostFormValues,
      label: "Native Shell",
      protocol: "localShell",
      username: "",
      hostname: "",
      port: "",
      authMethod: "privateKey",
      privateKeyPath: "~/.ssh/id_local",
      keyLabel: "Should Clear",
      jumpHostId: sampleHosts[0].id,
      sftpRoot: "/srv",
    });

    expect(created.hostname).toBe("localhost");
    expect(created.port).toBe(0);
    expect(created.authMethod).toBe("none");
    expect(created.privateKeyPath).toBe("");
    expect(created.keyLabel).toBe("");
    expect(created.jumpHostId).toBeUndefined();
    expect(created.sftpRoot).toBe("");
  });

  it("uses protocol defaults for telnet and serial inventory", () => {
    const telnetHost = createHostRecord({
      ...emptyHostFormValues,
      label: "Legacy BBS",
      protocol: "telnet",
      hostname: "bbs.internal",
      username: "ignored",
      port: "",
      authMethod: "password",
    });
    const serialHost = createHostRecord({
      ...emptyHostFormValues,
      label: "Console Cable",
      protocol: "serial",
      hostname: "/dev/cu.usbserial-1410",
      username: "ignored",
      port: "",
      authMethod: "privateKey",
    });

    expect(telnetHost.port).toBe(23);
    expect(telnetHost.username).toBe("");
    expect(telnetHost.authMethod).toBe("none");
    expect(serialHost.port).toBe(115200);
    expect(serialHost.username).toBe("");
    expect(serialHost.authMethod).toBe("none");
  });

  it("keeps mosh credential metadata when the host uses ssh-style auth", () => {
    const created = createHostRecord({
      ...emptyHostFormValues,
      label: "Ops Mosh",
      protocol: "mosh",
      hostname: "ops.internal",
      username: "ops",
      port: "",
      authMethod: "privateKey",
      privateKeyPath: "~/.ssh/id_ops",
      keyLabel: "Ops Key",
      hostKeyPolicy: "requireTrusted",
    });

    expect(created.port).toBe(22);
    expect(created.authMethod).toBe("privateKey");
    expect(created.privateKeyPath).toBe("~/.ssh/id_ops");
    expect(created.keyLabel).toBe("Ops Key");
    expect(created.hostKeyPolicy).toBe("requireTrusted");
  });

  it("renameGroup updates every host with the old name (P2-DM2)", () => {
    useHostsStore.setState({
      ...initialHostsState,
      hosts: [
        { ...sampleHosts[0], group: "Old" },
        { ...sampleHosts[1], group: "Old" },
        { ...sampleHosts[2], group: "Other" },
      ],
    });

    const touched = useHostsStore.getState().renameGroup("Old", "New");

    expect(touched).toBe(2);
    const groups = useHostsStore.getState().hosts.map((h) => h.group);
    expect(groups.filter((g) => g === "New")).toHaveLength(2);
    expect(groups.filter((g) => g === "Other")).toHaveLength(1);
    expect(groups.filter((g) => g === "Old")).toHaveLength(0);
  });

  it("renameGroup is a no-op when oldName is empty or matches newName (P2-DM2)", () => {
    expect(useHostsStore.getState().renameGroup("", "New")).toBe(0);
    expect(useHostsStore.getState().renameGroup("  ", "New")).toBe(0);
    expect(useHostsStore.getState().renameGroup("Same", "Same")).toBe(0);
  });

  it("removeGroup clears host.group on every host in that group (P2-DM2)", () => {
    useHostsStore.setState({
      ...initialHostsState,
      hosts: [
        { ...sampleHosts[0], group: "Doomed" },
        { ...sampleHosts[1], group: "Doomed" },
        { ...sampleHosts[2], group: "Survivor" },
      ],
    });

    const touched = useHostsStore.getState().removeGroup("Doomed");

    expect(touched).toBe(2);
    const groups = useHostsStore.getState().hosts.map((h) => h.group);
    expect(groups.filter((g) => g === "Doomed")).toHaveLength(0);
    expect(groups.filter((g) => g === "Survivor")).toHaveLength(1);
    expect(groups.filter((g) => g === "")).toHaveLength(2);
  });

  it("removeGroup with an empty name is a no-op (P2-DM2)", () => {
    expect(useHostsStore.getState().removeGroup("")).toBe(0);
    expect(useHostsStore.getState().removeGroup("   ")).toBe(0);
  });
});

describe("key binding snapshot and restore", () => {
  const keyPath = "~/.ssh/example_key";
  const hostWith = (id: string, path: string, label = "") => ({
    ...createHostRecord({ ...emptyHostFormValues, label: id, hostname: `${id}.example.test` }),
    id,
    privateKeyPath: path,
    keyLabel: label,
  });

  it("captures every host with the path, including ones typed in the host editor", () => {
    const hosts = [hostWith("a", keyPath, "Label A"), hostWith("b", keyPath), hostWith("c", "~/.ssh/other")];
    expect(snapshotKeyBindings(hosts, keyPath)).toEqual([
      { hostId: "a", keyLabel: "Label A" },
      { hostId: "b", keyLabel: "" },
    ]);
    expect(snapshotKeyBindings(hosts, "")).toEqual([]);
  });

  it("clearKeyByPath returns what it cleared and restore puts it back", () => {
    useHostsStore.setState({
      hosts: [hostWith("a", keyPath, "Label A"), hostWith("b", keyPath), hostWith("c", "~/.ssh/other")],
    });

    const cleared = useHostsStore.getState().clearKeyByPath(keyPath);
    expect(cleared.map((entry) => entry.hostId).sort()).toEqual(["a", "b"]);
    expect(useHostsStore.getState().hosts.filter((host) => host.privateKeyPath === keyPath)).toHaveLength(0);

    useHostsStore.getState().restoreKeyBindings(keyPath, cleared);
    const byId = new Map(useHostsStore.getState().hosts.map((host) => [host.id, host]));
    expect(byId.get("a")).toMatchObject({ privateKeyPath: keyPath, keyLabel: "Label A" });
    expect(byId.get("b")).toMatchObject({ privateKeyPath: keyPath, keyLabel: "" });
    expect(byId.get("c")?.privateKeyPath).toBe("~/.ssh/other");
  });

  it("restore leaves hosts that were re-pointed or removed during the window alone", () => {
    const hosts = [hostWith("a", ""), hostWith("b", "~/.ssh/newer"), hostWith("d", "")];
    const restored = restoreKeyBindingsInCollection(hosts, keyPath, [
      { hostId: "a", keyLabel: "Label A" },
      { hostId: "b", keyLabel: "Label B" },
      { hostId: "gone", keyLabel: "Label G" },
    ]);
    const byId = new Map(restored.map((host) => [host.id, host]));
    expect(byId.get("a")).toMatchObject({ privateKeyPath: keyPath, keyLabel: "Label A" });
    expect(byId.get("b")?.privateKeyPath).toBe("~/.ssh/newer");
    expect(byId.get("d")?.privateKeyPath).toBe("");
    expect(restored).toHaveLength(3);
  });
});
