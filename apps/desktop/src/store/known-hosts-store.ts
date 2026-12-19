import { demoWorkspace, withoutUntouchedSamples } from "../lib/demo-workspace";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { createTermsnipStorage } from "../lib/persistence";
import type { KnownHostScanResult } from "../lib/api";
import {
  createKnownHostId,
  createKnownHostRecord,
  sampleKnownHosts,
  type KnownHostRecord,
} from "../types/known-host";
import { useVaultSyncStore } from "./vault-sync-store";

function sortKnownHosts(knownHosts: KnownHostRecord[]) {
  return [...knownHosts].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

interface KnownHostsState {
  knownHosts: KnownHostRecord[];
  trustKnownHost: (entry: KnownHostScanResult) => void;
  removeKnownHost: (knownHostId: string) => void;
}

export const useKnownHostsStore = create<KnownHostsState>()(
  persist(
    (set) => ({
      knownHosts: demoWorkspace ? sortKnownHosts(sampleKnownHosts) : [],
      trustKnownHost: (entry) =>
        set((state) => {
          const record = createKnownHostRecord(entry);
          const existingId = createKnownHostId(record);
          useVaultSyncStore.getState().clearDeleted("knownHosts", existingId);

          return {
            knownHosts: sortKnownHosts([
              record,
              ...state.knownHosts.filter((knownHost) => knownHost.id !== existingId),
            ]),
          };
        }),
      removeKnownHost: (knownHostId) =>
        set((state) => {
          useVaultSyncStore.getState().markDeleted("knownHosts", knownHostId);
          return {
            knownHosts: sortKnownHosts(
              state.knownHosts.filter((knownHost) => knownHost.id !== knownHostId)
            ),
          };
        }),
    }),
    {
      name: "terminal-workspace-known-hosts",
      storage: createJSONStorage(() => createTermsnipStorage("terminal-workspace-known-hosts")),
      merge: (persisted, current) => {
        const saved = persisted as Partial<typeof current> | undefined;
        return {
          ...current,
          ...saved,
          knownHosts: withoutUntouchedSamples(saved?.knownHosts ?? current.knownHosts, sampleKnownHosts),
        };
      },
    }
  )
);
