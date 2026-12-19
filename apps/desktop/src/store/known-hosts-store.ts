import { demoKnownHostEntry } from "../lib/demo-backend";
import { demoWorkspace, withoutUntouchedSamples } from "../lib/demo-workspace";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { isTauriRuntime } from "../lib/backend-runtime";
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
      skipHydration: isTauriRuntime(),
      storage: createJSONStorage(() => createTermsnipStorage("terminal-workspace-known-hosts", { requireNativeRead: true })),
      merge: (persisted, current) => {
        const saved = persisted as Partial<typeof current> | undefined;
        const records = saved?.knownHosts ?? current.knownHosts;
        const knownHosts = demoWorkspace
          ? records
          : withoutUntouchedSamples(records, sampleKnownHosts).filter((record) => {
              const demo = demoKnownHostEntry(record.hostname, record.port);
              return record.algorithm !== demo.algorithm || record.publicKey !== demo.publicKey
                || record.fingerprint !== demo.fingerprint;
            });
        return { ...current, ...saved, knownHosts };
      },
    }
  )
);
