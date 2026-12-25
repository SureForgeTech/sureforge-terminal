// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGroupSettingsStore } from "../../store/group-settings-store";
import { useHostsStore } from "../../store/hosts-store";
import { sampleHosts } from "../../types/host";
import { HostGroupDialogs } from "./HostGroupDialogs";

beforeEach(() => {
  useHostsStore.setState({
    hosts: sampleHosts.map((host, index) => ({ ...host, group: index < 2 ? "Old" : "Other" })),
  });
  useGroupSettingsStore.setState({ groupSettings: { Old: { username: "deploy" } } });
});
afterEach(cleanup);

const groupSizes = () => {
  const sizes: Record<string, number> = {};
  for (const { group } of useHostsStore.getState().hosts) {
    sizes[group] = (sizes[group] ?? 0) + 1;
  }
  return sizes;
};

function renameTo(name: string) {
  const onRenamed = vi.fn();
  const onClose = vi.fn();
  render(<HostGroupDialogs action={{ kind: "rename", group: "Old" }} onClose={onClose} onRenamed={onRenamed} onRemoved={vi.fn()} />);
  const input = screen.getByLabelText("Group name");
  fireEvent.change(input, { target: { value: name } });
  return { onRenamed, onClose, submit: () => fireEvent.submit(input.closest("form")!) };
}

it("renames every host in the group and keeps the group's defaults", () => {
  const { onRenamed, onClose, submit } = renameTo("  New ");
  submit();

  expect(groupSizes()).toEqual({ New: 2, Other: sampleHosts.length - 2 });
  expect(useGroupSettingsStore.getState().groupSettings).toMatchObject({ New: { username: "deploy" } });
  expect(onRenamed).toHaveBeenCalledWith("New");
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps the old name's settings, for when saving the hosts fails", () => {
  renameTo("New").submit();
  expect(useGroupSettingsStore.getState().groupSettings.Old).toEqual({ username: "deploy" });
});

it("says when the new name joins another group, whose defaults stay as they are", () => {
  useGroupSettingsStore.getState().setGroupSettings("Other", { username: "ops" });
  const { submit } = renameTo("Other");
  const warning = screen.getByRole("status").textContent;
  expect(warning).toContain("The two groups become one.");
  expect(warning).toContain("Where a host sets none of its own, it gets the shared settings of “Other”");
  expect(warning).toContain("The shared settings of “Old” no longer apply.");
  submit();

  expect(groupSizes()).toEqual({ Other: sampleHosts.length });
  expect(useGroupSettingsStore.getState().groupSettings.Other).toEqual({ username: "ops" });
});

it("does not warn about a group whose stored settings are blank", () => {
  useGroupSettingsStore.setState({ groupSettings: { Old: { username: " ", environment: {} }, Other: {} } });
  renameTo("Other");
  expect(screen.getByRole("status").textContent).not.toContain("shared settings");
});

it("does not pick up settings left behind under the new name", () => {
  useGroupSettingsStore.setState({ groupSettings: { New: { username: "stale" } } });
  renameTo("New").submit();
  expect(useGroupSettingsStore.getState().groupSettings).toEqual({});
});

it("changes nothing for an empty or unchanged name", () => {
  const { onRenamed, submit } = renameTo("   ");
  submit();
  expect(groupSizes().Old).toBe(2);
  fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "Old" } });
  submit();
  expect(groupSizes().Old).toBe(2);
  expect(onRenamed).not.toHaveBeenCalled();
});

it("removes a group only once confirmed, and keeps its hosts", () => {
  const onClose = vi.fn();
  const onRemoved = vi.fn();
  render(
    <HostGroupDialogs
      action={{ kind: "remove", group: "Old" }}
      onClose={onClose}
      onRenamed={vi.fn()}
      onRemoved={onRemoved}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(groupSizes().Old).toBe(2);
  expect(onRemoved).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Remove group" }));
  expect(groupSizes()).toEqual({ "": 2, Other: sampleHosts.length - 2 });
  expect(onRemoved).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledTimes(2);
});
