export type RemoteEntryKind = "directory" | "file";

export interface RemoteFileEntry {
  name: string;
  path: string;
  kind: RemoteEntryKind;
  size: number;
  modifiedAt?: string;
  permissions?: string;
  /** The entry is a symlink, whatever it points at. */
  linked?: boolean;
  /**
   * Why no action can be offered on this entry, when none can. The native
   * listing reads a directory as text, and a name the text cannot describe
   * faithfully would send an action to another file. Such an entry is listed
   * with this reason and nothing else.
   */
  actionBlockedReason?: string | null;
}

export type TransferDirection = "upload" | "download" | "remote";
type TransferStatus = "queued" | "running" | "completed" | "failed";

export interface TransferItem {
  id: string;
  hostId: string;
  hostLabel: string;
  direction: TransferDirection;
  name: string;
  remotePath: string;
  status: TransferStatus;
  bytes?: number;
  createdAt: string;
  updatedAt: string;
  errorMessage?: string;
}

export function createTransferItem(
  values: Pick<TransferItem, "hostId" | "hostLabel" | "direction" | "name" | "remotePath" | "bytes">
): TransferItem {
  const now = new Date().toISOString();

  return {
    id: crypto.randomUUID(),
    status: "queued",
    createdAt: now,
    updatedAt: now,
    ...values,
  };
}
