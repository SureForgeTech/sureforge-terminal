import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CopyKeyToHostDialog } from "../components/keys/CopyKeyToHostDialog";
import { KeyEditor } from "../components/keys/KeyEditor";
import { KeyList } from "../components/keys/KeyList";
import {
  copyKeyToHost,
  generatePrivateKey,
  importPrivateKeyFromBody,
  inspectPrivateKey,
  scanKnownHost,
} from "../lib/api";
import {
  formatBackendFailure,
  formatCopyKeyToHostFailure,
} from "../lib/backend-failure-messages";
import { pushUndoToast } from "../lib/undo-toast";
import { validatePastedPrivateKey } from "../lib/private-key-validation";
import { hostSupportsTrustedKeys } from "../types/host";
import { useHostsStore } from "../store/hosts-store";
import { useKnownHostsStore } from "../store/known-hosts-store";
import { useKeysStore } from "../store/keys-store";
import {
  emptyGenerateKeyValues,
  type GenerateKeyValues,
  type ImportKeyValues,
} from "../types/key";

function deriveLabel(path: string) {
  return path.split("/").filter(Boolean).slice(-1)[0] ?? "Imported key";
}

export function KeysPage() {
  const [searchParams] = useSearchParams();
  const hosts = useHostsStore((state) => state.hosts);
  const keyHosts = useMemo(
    () => hosts.filter((host) => hostSupportsTrustedKeys(host.protocol)),
    [hosts],
  );
  const assignKey = useHostsStore((state) => state.assignKey);
  const clearKeyByPath = useHostsStore((state) => state.clearKeyByPath);
  const keys = useKeysStore((state) => state.keys);
  const knownHosts = useKnownHostsStore((state) => state.knownHosts);
  const trustKnownHost = useKnownHostsStore((state) => state.trustKnownHost);
  const removeKnownHost = useKnownHostsStore((state) => state.removeKnownHost);
  const importKey = useKeysStore((state) => state.importKey);
  const addGeneratedKey = useKeysStore((state) => state.addGeneratedKey);
  const deleteKey = useKeysStore((state) => state.deleteKey);
  const assignHost = useKeysStore((state) => state.assignHost);
  const hostsById = useMemo(
    () => Object.fromEntries(hosts.map((host) => [host.id, host])),
    [hosts]
  );

  const [selectedKeyId, setSelectedKeyId] = useState<string>();
  const [assignHostId, setAssignHostId] = useState("");
  const [editorMode, setEditorMode] = useState<"import" | "generate">("import");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorError, setEditorError] = useState<string>();
  const [scanHostId, setScanHostId] = useState("");
  const [scanBusy, setScanBusy] = useState(false);
  const [scanError, setScanError] = useState<string>();
  const [scanResults, setScanResults] = useState<
    Awaited<ReturnType<typeof scanKnownHost>>["entries"]
  >([]);
  // T12: ssh-copy-id state.
  const [copyKeyId, setCopyKeyId] = useState<string | undefined>(undefined);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState<string | undefined>(undefined);
  const [copySuccess, setCopySuccess] = useState<string | undefined>(undefined);

  const selectedKey = keys.find((key) => key.id === selectedKeyId) ?? keys[0];
  const resolvedAssignHostId =
    (assignHostId ? keyHosts.find((host) => host.id === assignHostId) : keyHosts[0])?.id ?? "";
  const resolvedScanHostId =
    (scanHostId ? keyHosts.find((host) => host.id === scanHostId) : keyHosts[0])?.id ?? "";
  const requestedScanHostId = searchParams.get("scanHost") ?? "";
  const autoScanRequested = searchParams.get("autoScan") === "1";
  const autoScanKeyRef = useRef<string | undefined>(undefined);

  const closeEditor = () => {
    setEditorOpen(false);
    setEditorError(undefined);
    setEditorBusy(false);
  };

  const handleImport = async (values: ImportKeyValues) => {
    setEditorBusy(true);
    setEditorError(undefined);

    try {
      const pasted = values.pastedKeyBody.trim();
      let metadata;
      if (pasted) {
        // T13: validate the body shape client-side before the
        // backend writes anything to disk.
        const validation = validatePastedPrivateKey(pasted);
        if (!validation.ok) {
          throw new Error(validation.reason ?? "Pasted key body is invalid.");
        }
        metadata = await importPrivateKeyFromBody({
          path: values.privateKeyPath.trim(),
          body: pasted,
        });
      } else {
        metadata = await inspectPrivateKey(values.privateKeyPath.trim());
      }
      const keyId = importKey(
        values.label.trim() || metadata.comment || deriveLabel(metadata.privateKeyPath),
        metadata,
        values.hasPassphrase
      );
      setSelectedKeyId(keyId);
      closeEditor();
    } catch (error) {
      setEditorBusy(false);
      setEditorError(formatBackendFailure(error));
    }
  };

  const handleGenerate = async (values: GenerateKeyValues) => {
    setEditorBusy(true);
    setEditorError(undefined);

    try {
      const metadata = await generatePrivateKey({
        comment:
          values.comment.trim() || values.label.trim() || emptyGenerateKeyValues.comment,
        passphrase: values.passphrase,
        path: values.privateKeyPath.trim(),
        type: values.type,
      });
      const keyId = addGeneratedKey(
        values.label.trim() || metadata.comment || deriveLabel(metadata.privateKeyPath),
        metadata,
        Boolean(values.passphrase)
      );
      setSelectedKeyId(keyId);
      closeEditor();
    } catch (error) {
      setEditorBusy(false);
      setEditorError(formatBackendFailure(error));
    }
  };

  // UX-13: undoable delete. The key record leaves the inventory immediately;
  // an Undo toast offers a 5-second window. Host bindings are cleared right
  // away (matching the previous hard-delete behaviour). The bindings that
  // were actually cleared are captured first, so Undo restores exactly those
  // hosts, including ones whose key path was typed in the host editor.
  const handleDeleteKey = (keyId: string) => {
    const deletedKey = deleteKey(keyId);
    if (!deletedKey) {
      return;
    }

    const clearedBindings = clearKeyByPath(deletedKey.privateKeyPath);
    if (selectedKeyId === keyId) {
      setSelectedKeyId(undefined);
    }

    pushUndoToast("keys", `Removed "${deletedKey.label}" from Keys. Files on disk are unchanged.`, () => {
      // Bound to this key's id: a no-op if a newer delete replaced this one.
      const restored = useKeysStore.getState().restoreDeletedKey(deletedKey.id);
      if (restored) {
        useHostsStore.getState().restoreKeyBindings(restored.privateKeyPath, clearedBindings);
      }
    });
  };

  const runKnownHostScan = useCallback(async (hostId = resolvedScanHostId) => {
    const targetHost = keyHosts.find((host) => host.id === hostId);
    if (!targetHost) {
      return;
    }

    setScanBusy(true);
    setScanError(undefined);

    try {
      const result = await scanKnownHost(targetHost.hostname, targetHost.port);
      setScanResults(result.entries);
    } catch (error) {
      setScanResults([]);
      setScanError(formatBackendFailure(error));
    } finally {
      setScanBusy(false);
    }
  }, [keyHosts, resolvedScanHostId]);

  // #257: was a useEffect on [requestedScanHostId] that mirrored the requested
  // host (from the ?scanHost= query param) into local state. Derived state, not
  // an external system, so it is adjusted during render per React's guidance.
  // The equality guard is kept: it stops a re-render when the param resolves to
  // the host already selected, which is the common case when the palette
  // navigates here for a host the user is already scanning.
  // The previous value is tracked UNCONDITIONALLY, mirroring the effect's
  // dependency array — the falsy check belongs inside, exactly where the old
  // effect's early return was. Gating the tracking on truthiness instead would
  // regress: with ?scanHost=A cleared and then set back to A, `previous` would
  // still hold A from before the clear and the update would never fire.
  const [previousRequestedScanHostId, setPreviousRequestedScanHostId] =
    useState(requestedScanHostId);
  if (requestedScanHostId !== previousRequestedScanHostId) {
    setPreviousRequestedScanHostId(requestedScanHostId);
    if (requestedScanHostId) {
      setScanHostId((current) => (current === requestedScanHostId ? current : requestedScanHostId));
    }
  }

  useEffect(() => {
    if (!autoScanRequested || !requestedScanHostId) {
      return;
    }

    if (!keyHosts.some((host) => host.id === requestedScanHostId)) {
      return;
    }

    const autoScanKey = `${requestedScanHostId}:${autoScanRequested}`;
    if (autoScanKeyRef.current === autoScanKey) {
      return;
    }

    autoScanKeyRef.current = autoScanKey;
    void runKnownHostScan(requestedScanHostId);
  }, [autoScanRequested, keyHosts, requestedScanHostId, runKnownHostScan]);

  return (
    <>
      <section className="flex h-full min-h-0 flex-col gap-4">
        <div className="rounded-[22px] border border-slate-800/80 bg-slate-950/45 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="max-w-3xl text-sm leading-6 text-slate-400">
              {keys.length} keys • import existing identities, generate new ones locally, and keep
              passphrases out of the saved inventory
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  setEditorMode("import");
                  setEditorOpen(true);
                }}
                className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-200 transition hover:border-slate-500 hover:text-white"
              >
                Import key
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditorMode("generate");
                  setEditorOpen(true);
                }}
                className="rounded-lg bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300"
              >
                Generate key
              </button>
            </div>
          </div>
        </div>

        <div className="min-h-0 flex flex-1 flex-col gap-3">
          <div className="min-h-0 flex-1">
            <KeyList
              keys={keys}
              hosts={hostsById}
              selectedKeyId={selectedKey?.id}
              onSelect={setSelectedKeyId}
              onDelete={handleDeleteKey}
              onCopyToHost={(keyId) => {
                setCopyKeyId(keyId);
                setCopyError(undefined);
                setCopySuccess(undefined);
              }}
              renderExpandedContent={(key) => (
                <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,0.95fr)]">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3 sm:col-span-2">
                      <p className="text-[11px] uppercase tracking-[0.18em] text-slate-500">
                        Fingerprint
                      </p>
                      <p className="mt-2 break-all text-sm text-slate-100">{key.fingerprint}</p>
                    </div>
                    <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3">
                      <p className="text-[11px] uppercase tracking-[0.18em] text-slate-500">
                        Metadata
                      </p>
                      <p className="mt-2 text-sm text-slate-100">
                        {key.algorithm} · {key.bits || "?"} bits · {key.source}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        {key.comment} {key.hasPassphrase ? "· passphrase set" : ""}
                      </p>
                    </div>
                    <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3">
                      <p className="text-[11px] uppercase tracking-[0.18em] text-slate-500">
                        Private key path
                      </p>
                      <p className="mt-2 break-all text-sm text-slate-100">{key.privateKeyPath}</p>
                    </div>
                  </div>

                  <div className="rounded-[18px] border border-slate-800 bg-slate-900/60 p-3">
                    <p className="text-[11px] uppercase tracking-[0.18em] text-slate-500">
                      Default key for a host
                    </p>
                    <select
                      aria-label="Host to use this key"
                      value={resolvedAssignHostId}
                      disabled={!keyHosts.length}
                      onChange={(event) => setAssignHostId(event.target.value)}
                      className="mt-2 w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
                    >
                      {!resolvedAssignHostId && (
                        <option value="" disabled>{keyHosts.length ? "Choose a host" : "No eligible hosts"}</option>
                      )}
                      {keyHosts.map((host) => (
                        <option key={host.id} value={host.id}>
                          {host.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!resolvedAssignHostId}
                      onClick={() => {
                        if (!resolvedAssignHostId) {
                          return;
                        }

                        assignHost(key.id, resolvedAssignHostId);
                        assignKey(resolvedAssignHostId, {
                          label: key.label,
                          privateKeyPath: key.privateKeyPath,
                        });
                      }}
                      className="mt-3 w-full rounded-xl bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Use as default key
                    </button>
                  </div>
                </div>
              )}
            />
          </div>

          <section className="rounded-[22px] border border-slate-800/80 bg-slate-950/45 p-3">
              <div className="flex items-center justify-between gap-3">
                <p className="text-[10px] uppercase tracking-[0.16em] text-slate-500">
                  Known hosts
                </p>
                <button
                  type="button"
                  onClick={() => void runKnownHostScan()}
                  disabled={!resolvedScanHostId || scanBusy}
                  className="rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-slate-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {scanBusy ? "Scanning…" : "Scan"}
                </button>
              </div>

              <select
                aria-label="Host to scan for a server key"
                value={resolvedScanHostId}
                disabled={!keyHosts.length || scanBusy}
                onChange={(event) => {
                  setScanHostId(event.target.value);
                  setScanResults([]);
                  setScanError(undefined);
                }}
                className="mt-2 w-full rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 outline-none transition focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
              >
                {!resolvedScanHostId && (
                  <option value="" disabled>{keyHosts.length ? "Choose a host" : "No eligible hosts"}</option>
                )}
                {keyHosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.label}
                  </option>
                ))}
              </select>

              {scanError ? (
                <div role="alert" className="mt-2 rounded-[14px] border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-100">
                  {scanError}
                </div>
              ) : null}

              <div className="mt-2 space-y-2">
                {scanResults.map((entry) => (
                  <div
                    key={`${entry.hostname}:${entry.port}:${entry.algorithm}`}
                    className="rounded-[14px] border border-slate-800 bg-slate-950/60 px-3 py-2"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-sm font-medium text-slate-100">
                        {entry.hostname}:{entry.port}
                      </p>
                      <button
                        type="button"
                        onClick={() => trustKnownHost(entry)}
                        className="rounded-lg bg-emerald-400 px-2.5 py-1 text-[11px] font-medium text-slate-950 transition hover:bg-emerald-300"
                      >
                        Trust
                      </button>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-400">
                      {entry.algorithm} · {entry.fingerprint}
                    </p>
                  </div>
                ))}
              </div>

              <div className="mt-3 space-y-2">
                {knownHosts.length ? (
                  knownHosts.map((knownHost) => (
                    <div
                      key={knownHost.id}
                      className="rounded-[14px] border border-slate-800 bg-slate-950/60 px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-sm font-medium text-slate-100">
                          {knownHost.hostname}:{knownHost.port}
                        </p>
                        <button
                          type="button"
                          onClick={() => removeKnownHost(knownHost.id)}
                          className="rounded-lg border border-rose-500/40 px-2.5 py-1 text-[11px] text-rose-200 transition hover:border-rose-400 hover:text-white"
                        >
                          Remove
                        </button>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-400">
                        {knownHost.algorithm} · {knownHost.fingerprint}
                      </p>
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-slate-500">
                    No trusted host keys stored yet.
                  </p>
                )}
              </div>
          </section>
        </div>
      </section>

      <KeyEditor
        key={`${editorMode}-${editorOpen ? "open" : "closed"}`}
        mode={editorMode}
        open={editorOpen}
        busy={editorBusy}
        errorMessage={editorError}
        onClose={closeEditor}
        onImport={handleImport}
        onGenerate={handleGenerate}
      />

      <CopyKeyToHostDialog
        key={copyKeyId ?? "closed"}
        open={Boolean(copyKeyId)}
        keyRecord={keys.find((k) => k.id === copyKeyId)}
        hosts={hosts}
        busy={copyBusy}
        errorMessage={copyError}
        successMessage={copySuccess}
        onCancel={() => {
          setCopyKeyId(undefined);
          setCopyError(undefined);
          setCopySuccess(undefined);
        }}
        onConfirm={async (hostId) => {
          const keyRecord = keys.find((k) => k.id === copyKeyId);
          const host = hosts.find((h) => h.id === hostId && h.protocol === "ssh");
          if (!keyRecord || !host) {
            return;
          }
          setCopyBusy(true);
          setCopyError(undefined);
          setCopySuccess(undefined);
          try {
            const result = await copyKeyToHost({
              privateKeyPath: keyRecord.privateKeyPath,
              host: {
                hostname: host.hostname,
                port: host.port,
                username: host.username,
                authMethod: host.authMethod,
                privateKeyPath: host.privateKeyPath,
                password: "",
                passphrase: "",
                hostKeyPolicy: host.hostKeyPolicy,
                agentForwarding: host.agentForwarding,
                protocol: host.protocol,
                environment: host.environment,
              },
            });
            if (result.ok) {
              setCopySuccess(`Installed key on ${host.label}.`);
            } else {
              setCopyError(formatCopyKeyToHostFailure(result));
            }
          } catch (error) {
            setCopyError(formatBackendFailure(error));
          } finally {
            setCopyBusy(false);
          }
        }}
      />
    </>
  );
}
