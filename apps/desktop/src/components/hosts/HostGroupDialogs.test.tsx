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
  render(<HostGroupDialogs action={{ kind: "rename", group: "Old" }} onClose={onClose} onRenamed={onRenamed} />);
  const input = screen.getByLabelText("Group name");
  fireEvent.change(input, { target: { value: name } });
  return { onRenamed, onClose, submit: () => fireEvent.submit(input.closest("form")!) };
}

it("renames every host in the group and keeps the group's defaults", () => {
  const { onRenamed, onClose, submit } = renameTo("  New ");
  submit();

  expect(groupSizes()).toEqual({ New: 2, Other: sampleHosts.length - 2 });
  expect(useGroupSettingsStore.getState().groupSettings).toEqual({ New: { username: "deploy" } });
  expect(onRenamed).toHaveBeenCalledWith("New");
  expect(onClose).toHaveBeenCalledOnce();
});

it("says when the new name joins another group, whose defaults stay as they are", () => {
  useGroupSettingsStore.getState().setGroupSettings("Other", { username: "ops" });
  const { submit } = renameTo("Other");
  expect(screen.getByRole("status").textContent).toContain("The two groups become one.");
  submit();

  expect(groupSizes()).toEqual({ Other: sampleHosts.length });
  expect(useGroupSettingsStore.getState().groupSettings.Other).toEqual({ username: "ops" });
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
  render(<HostGroupDialogs action={{ kind: "remove", group: "Old" }} onClose={onClose} onRenamed={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(groupSizes().Old).toBe(2);

  fireEvent.click(screen.getByRole("button", { name: "Remove group" }));
  expect(groupSizes()).toEqual({ "": 2, Other: sampleHosts.length - 2 });
  expect(onClose).toHaveBeenCalledTimes(2);
});
