// Modal that surfaces the host-key fingerprint inline during the connect
// flow (P2-FP). Replaces the "navigate to /keys, scan, trust, navigate
// back" dance the review (§3.S-1, §6.1) called out as alternative clients' worst
// onboarding cliff.
//
// Multiple key candidates (one per algorithm — ed25519 / rsa / ecdsa) are
// shown together so the user can pick. The default selection is the first
// entry which is typically ed25519 (returned first by ssh-keyscan when
// available).

import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  type FingerprintTrustPromptRequest,
  useFingerprintTrustPromptStore,
} from "../../store/fingerprint-trust-prompt-store";
import { Modal } from "./Modal";

function FingerprintTrustPromptForm({ pendingRequest }: { pendingRequest: FingerprintTrustPromptRequest }) {
  const clearPrompt = useFingerprintTrustPromptStore((state) => state.clearPrompt);
  const [selectedAlgorithm, setSelectedAlgorithm] = useState<string>(
    () => pendingRequest.candidates[0]?.algorithm ?? ""
  );
  const selected = pendingRequest.candidates.find(
    (entry) => entry.algorithm === selectedAlgorithm
  );

  return (
    <>
      <p className="text-sm leading-5 text-slate-300">
        First connection to{" "}
        <code className="break-all text-slate-100">{pendingRequest.hostname}:{pendingRequest.port}</code>.
        Compare the fingerprint with one you obtained independently from the host operator.
      </p>

      <fieldset className="mt-3 space-y-1.5">
        <legend className="sr-only">Host key fingerprint</legend>
        {pendingRequest.candidates.map((candidate) => {
          const checked = candidate.algorithm === selectedAlgorithm;
          return (
            <label
              key={candidate.algorithm}
              className={`flex cursor-pointer flex-col gap-1 rounded-control border px-3 py-2 transition ${
                checked
                  ? "border-blue-300/55 bg-blue-300/10"
                  : "border-slate-800 bg-slate-950/60 hover:border-slate-600"
              }`}
            >
              <span className="flex items-center gap-2">
                <input
                  type="radio"
                  name="trust-key"
                  value={candidate.algorithm}
                  checked={checked}
                  onChange={() => setSelectedAlgorithm(candidate.algorithm)}
                  className="h-4 w-4 accent-blue-300"
                />
                <span className="text-sm font-medium text-slate-100">
                  {candidate.algorithm}
                </span>
              </span>
              <code className="block break-all text-xs text-slate-300">
                {candidate.fingerprint}
              </code>
            </label>
          );
        })}
      </fieldset>

      <p className="mt-3 border-l-2 border-amber-400/60 pl-2.5 text-sm leading-5 text-amber-100">
        If the fingerprint differs or you can’t verify it, reject the key to stop the connection.
      </p>

      <div className="mt-4 flex justify-end gap-2 border-t border-[var(--shell-border)] pt-3">
        <button type="button" autoFocus onClick={() => clearPrompt(null)} className="tw-workspace-action">
          Reject
        </button>
        <button
          type="button"
          disabled={!selected}
          onClick={() => { if (selected) clearPrompt(selected); }}
          className="tw-workspace-action tw-workspace-action-primary"
        >
          Trust this key
        </button>
      </div>
    </>
  );
}

export function FingerprintTrustPrompt() {
  const location = useLocation();
  const pendingRequest = useFingerprintTrustPromptStore((state) => state.pendingRequest);
  const clearPrompt = useFingerprintTrustPromptStore((state) => state.clearPrompt);

  // If the user navigates away mid-prompt, treat it as a rejection so
  // pending callers don't stay deadlocked. Mirrors the
  // ConnectionSecretPrompt's behaviour.
  useEffect(() => {
    if (!pendingRequest) {
      return;
    }
    return () => {
      clearPrompt(null);
    };
  }, [clearPrompt, location.pathname, pendingRequest]);

  return (
    <Modal
      open={Boolean(pendingRequest)}
      title={pendingRequest ? `Trust ${pendingRequest.hostLabel}?` : "Trust host key"}
      onClose={() => clearPrompt(null)}
      className="max-w-xl"
    >
      {pendingRequest ? (
        // #510: say that a decision is needed even before the dialog takes
        // focus; an alert inserted with its text is announced on arrival.
        <p role="alert" className="sr-only">
          Host key approval needed for {pendingRequest.hostLabel}.
        </p>
      ) : null}
      {pendingRequest ? (
        <FingerprintTrustPromptForm
          key={`${pendingRequest.hostId}:${pendingRequest.port}`}
          pendingRequest={pendingRequest}
        />
      ) : null}
    </Modal>
  );
}
