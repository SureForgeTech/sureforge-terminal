// Rename a group of hosts, or remove it and leave its hosts ungrouped.
//
// A group is only the text in `host.group`, so both are edits to every host
// that carries it (see `useHostsStore.renameGroup` and `removeGroup`).

import { useState } from "react";
import { useGroupSettingsStore } from "../../store/group-settings-store";
import { useHostsStore } from "../../store/hosts-store";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { Modal } from "../common/Modal";
import { HOST_GROUP_FILTER_ID } from "./HostFilterBar";

export interface HostGroupAction {
  kind: "rename" | "remove";
  group: string;
}

interface HostGroupDialogsProps {
  action: HostGroupAction | null;
  onClose: () => void;
  onRenamed: (name: string) => void;
  onRemoved: () => void;
}

const FORM_ID = "rename-host-group";

/** Whether the group shares anything with its hosts. Saving a blank form in Settings stores an empty record. */
function useHasSharedSettings(group: string) {
  return useGroupSettingsStore((state) =>
    Object.values(state.groupSettings[group] ?? {}).some((value) =>
      typeof value === "string" ? value.trim() : value && Object.keys(value).length > 0
    )
  );
}

function hostCount(count: number) {
  return `${count} host${count === 1 ? "" : "s"}`;
}

/**
 * Rename the group, and keep the settings it gives its hosts under the new
 * name. A group that already has hosts under that name keeps its own; settings
 * left behind under a name without hosts are replaced.
 *
 * The old name's settings stay stored. The hosts are saved in the background,
 * and if that save fails they are back in the old group on the next start.
 */
function renameGroupAndSettings(oldName: string, newName: string) {
  const joinsExistingGroup = useHostsStore.getState().hosts.some((host) => host.group === newName);
  useHostsStore.getState().renameGroup(oldName, newName);

  const { groupSettings, setGroupSettings, clearGroupSettings } = useGroupSettingsStore.getState();
  const settings = groupSettings[oldName];
  if (!joinsExistingGroup) {
    if (settings) {
      setGroupSettings(newName, settings);
    } else {
      clearGroupSettings(newName);
    }
  }
}

function RenameForm({ group, onClose, onRenamed }: { group: string } & Pick<HostGroupDialogsProps, "onClose" | "onRenamed">) {
  const [name, setName] = useState(group);
  const trimmed = name.trim();
  const joined = useHostsStore((state) =>
    trimmed === group ? 0 : state.hosts.filter((host) => host.group === trimmed).length
  );
  const hasSettings = useHasSharedSettings(group);
  const joinedHasSettings = useHasSharedSettings(trimmed);

  return (
    <form
      id={FORM_ID}
      onSubmit={(event) => {
        event.preventDefault();
        if (!trimmed) {
          return;
        }
        if (trimmed !== group) {
          renameGroupAndSettings(group, trimmed);
          onRenamed(trimmed);
        }
        onClose();
      }}
    >
      <label className="block">
        <span className="text-sm text-slate-300">Group name</span>
        <input
          autoFocus
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          onFocus={(event) => event.target.select()}
          className="mt-2 w-full rounded-2xl border border-slate-700 bg-slate-950/70 px-4 py-3 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
        />
      </label>
      {trimmed && joined > 0 ? (
        <p role="status" className="mt-2 text-xs text-amber-200">
          “{trimmed}” already exists with {hostCount(joined)}. The two groups become one.
          {joinedHasSettings
            ? ` Where a host sets none of its own, it gets the shared settings of “${trimmed}”, such as a user name or jump host.`
            : ""}
          {hasSettings ? ` The shared settings of “${group}” no longer apply.` : ""}
        </p>
      ) : null}
    </form>
  );
}

export function HostGroupDialogs({ action, onClose, onRenamed, onRemoved }: HostGroupDialogsProps) {
  const group = action?.group ?? "";
  const count = useHostsStore((state) => state.hosts.filter((host) => host.group === group).length);
  const hasSettings = useHasSharedSettings(group);

  return (
    <>
      <Modal
        open={action?.kind === "rename"}
        title="Rename group"
        description={`The new name applies to ${hostCount(count)} in “${group}”.`}
        onClose={onClose}
        className="max-w-xl"
        footer={
          <div className="flex justify-end gap-3">
            <button type="button" onClick={onClose} className="tw-workspace-action">
              Cancel
            </button>
            <button type="submit" form={FORM_ID} className="tw-workspace-action tw-workspace-action-primary">
              Rename
            </button>
          </div>
        }
      >
        {action?.kind === "rename" ? (
          <RenameForm key={group} group={group} onClose={onClose} onRenamed={onRenamed} />
        ) : null}
      </Modal>
      <ConfirmDialog
        open={action?.kind === "remove"}
        title="Remove group"
        description={`This removes the group “${group}”. Its ${hostCount(count)} stay saved, without a group.${
          hasSettings ? " They no longer get its shared settings, such as a user name or jump host." : ""
        }`}
        confirmLabel="Remove group"
        onCancel={onClose}
        onConfirm={() => {
          useHostsStore.getState().removeGroup(group);
          onRemoved();
          // The button that opened this goes away with the group.
          document.getElementById(HOST_GROUP_FILTER_ID)?.focus();
          onClose();
        }}
      />
    </>
  );
}
