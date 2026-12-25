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
}

const FORM_ID = "rename-host-group";

function hostCount(count: number) {
  return `${count} host${count === 1 ? "" : "s"}`;
}

/** Rename the group, and keep the defaults it gives its hosts under the new name. */
function renameGroupAndSettings(oldName: string, newName: string) {
  const joinsExistingGroup = useHostsStore.getState().hosts.some((host) => host.group === newName);
  useHostsStore.getState().renameGroup(oldName, newName);

  const { groupSettings, setGroupSettings, clearGroupSettings } = useGroupSettingsStore.getState();
  const settings = groupSettings[oldName];
  // The hosts of a group that already has this name keep that group's defaults.
  if (settings && !joinsExistingGroup) {
    setGroupSettings(newName, settings);
    clearGroupSettings(oldName);
  }
}

function RenameForm({ group, onClose, onRenamed }: { group: string } & Omit<HostGroupDialogsProps, "action">) {
  const [name, setName] = useState(group);
  const trimmed = name.trim();
  const joined = useHostsStore((state) =>
    trimmed === group ? 0 : state.hosts.filter((host) => host.group === trimmed).length
  );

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
        </p>
      ) : null}
    </form>
  );
}

export function HostGroupDialogs({ action, onClose, onRenamed }: HostGroupDialogsProps) {
  const group = action?.group ?? "";
  const count = useHostsStore((state) => state.hosts.filter((host) => host.group === group).length);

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
        description={`This removes the group “${group}”. Its ${hostCount(count)} stay saved, without a group.`}
        confirmLabel="Remove group"
        onCancel={onClose}
        onConfirm={() => {
          useHostsStore.getState().removeGroup(group);
          // The button that opened this goes away with the group.
          document.getElementById(HOST_GROUP_FILTER_ID)?.focus();
          onClose();
        }}
      />
    </>
  );
}
