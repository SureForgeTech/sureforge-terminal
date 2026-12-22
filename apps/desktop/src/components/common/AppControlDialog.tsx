// #765: confirmation surface for app-control requests.
//
// The dialog shows the exact request behind a confirmation. Terminal's own
// sentences are fixed text; every caller-supplied value lives in a delimited
// monospace block, already escaped by the gate. The request object never
// changes while the dialog is open — the only live value is the non-interactive
// counter of newer requests that were dropped.

import { useAppControlStore } from "../../store/app-control-store";
import { Modal } from "./Modal";

export function AppControlDialog() {
  const pending = useAppControlStore((state) => state.pending);
  const droppedCount = useAppControlStore((state) => state.droppedCount);
  const approvePendingRequest = useAppControlStore((state) => state.approvePendingRequest);
  const cancelPendingRequest = useAppControlStore((state) => state.cancelPendingRequest);
  const open = pending !== null;

  return (
    <Modal
      open={open}
      title="Allow another app to control Terminal?"
      description="Another app on this Mac sent the request below. Terminal will do nothing unless you choose Allow."
      onClose={cancelPendingRequest}
      className="max-w-xl"
      footer={
        pending ? (
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={cancelPendingRequest}
              autoFocus
              className="rounded-2xl border border-[color:var(--shell-border)] px-4 py-2 text-sm text-[color:var(--shell-text)] transition hover:border-[color:var(--shell-muted)]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={approvePendingRequest}
              className="rounded-2xl bg-[color:var(--shell-accent)] px-4 py-2 text-sm font-medium text-[color:var(--shell-accent-ink)] transition hover:opacity-90"
            >
              Allow
            </button>
          </div>
        ) : null
      }
    >
      {pending ? (
        <div className="space-y-3 text-sm text-[color:var(--shell-text)]">
          <p>{pending.actionSentence}</p>

          <dl className="space-y-1.5">
            {pending.fields.map((field) => (
              <div key={field.label} className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-baseline gap-2">
                <dt className="text-[color:var(--shell-muted)]">{field.label}</dt>
                <dd className="min-w-0">
                  <code className="block whitespace-pre-wrap break-all rounded-control border border-[color:var(--shell-border)] bg-black/10 px-2 py-1 font-mono text-xs">
                    {field.value}
                  </code>
                </dd>
              </div>
            ))}
          </dl>

          {pending.noticeText !== undefined ? (
            <div>
              <p className="text-[color:var(--shell-muted)]">Notice text (requested by another app)</p>
              <code className="mt-1 block whitespace-pre-wrap break-all rounded-control border border-[color:var(--shell-border)] bg-black/10 px-2 py-1 font-mono text-xs">
                {pending.noticeText}
              </code>
            </div>
          ) : null}

          <div>
            <p id={`app-control-raw-${pending.id}`} className="text-[color:var(--shell-muted)]">
              Raw request
            </p>
            <pre
              aria-labelledby={`app-control-raw-${pending.id}`}
              className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-control border border-[color:var(--shell-border)] bg-black/10 px-2 py-1 font-mono text-xs"
            >
              <code>{pending.rawDisplay}</code>
            </pre>
          </div>

          {droppedCount > 0 ? (
            <p role="status" className="text-xs text-[color:var(--shell-muted)]">
              {droppedCount === 1
                ? "1 newer request was dropped while this prompt was open."
                : `${droppedCount} newer requests were dropped while this prompt was open.`}
            </p>
          ) : null}

          <p className="text-xs text-[color:var(--shell-muted)]">
            Allow performs only this request, once. Closing this dialog or choosing Cancel does nothing.
          </p>
        </div>
      ) : null}
    </Modal>
  );
}
