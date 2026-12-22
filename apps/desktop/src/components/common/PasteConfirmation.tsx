// #755: the confirmation shown before a paste that could run by itself
// reaches a session. The text is the one held when the dialog opened, never
// a fresh clipboard read, and Cancel sends nothing.

import {
  countPasteCharacters,
  countPasteLines,
  renderPastePreview,
  type PasteRiskReason,
  type PendingPaste,
} from "../../lib/paste-guard";
import { Modal } from "./Modal";

interface PasteConfirmationProps {
  request: PendingPaste | null;
  /** How many other sessions the broadcast would also reach. */
  broadcastReceivers: number;
  onConfirm: () => void;
  onCancel: () => void;
}

const REASON_TEXT: Record<PasteRiskReason, string> = {
  "control-characters":
    "It contains control characters that the terminal can act on, not just print.",
  "line-break-without-bracketed-paste":
    "It contains a line break, and the program in this tab has not turned on bracketed paste, so a line could run immediately.",
  "line-break-broadcast":
    "Broadcast is on, so the text goes to every session taking part.",
};

export function PasteConfirmation({
  request,
  broadcastReceivers,
  onConfirm,
  onCancel,
}: PasteConfirmationProps) {
  const open = request !== null;
  const lines = request ? countPasteLines(request.text) : 0;
  const characters = request ? countPasteCharacters(request.text) : 0;
  const { preview, truncated } = request
    ? renderPastePreview(request.text)
    : { preview: "", truncated: false };
  const reasons = request?.reasons ?? [];
  const broadcast = reasons.includes("line-break-broadcast");

  return (
    <Modal
      open={open}
      title="Paste this text?"
      description="A terminal can run what it contains. Review it before it is sent."
      onClose={onCancel}
      className="max-w-2xl"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            autoFocus
            onClick={onCancel}
            className="rounded-2xl border border-slate-700 px-4 py-2 text-sm text-slate-300 transition hover:border-slate-500 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-2xl bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300"
          >
            Paste
          </button>
        </div>
      }
    >
      <ul className="space-y-1 text-sm leading-5 text-amber-100">
        {reasons.map((reason) => (
          <li key={reason}>{REASON_TEXT[reason]}</li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-slate-400">
        {lines} {lines === 1 ? "line" : "lines"}, {characters}{" "}
        {characters === 1 ? "character" : "characters"}
        {broadcast
          ? ` · also sent to ${broadcastReceivers} other ${
              broadcastReceivers === 1 ? "session" : "sessions"
            }`
          : ""}
      </p>
      <pre
        aria-label="Text to paste"
        className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 font-mono text-[12px] leading-5 text-slate-100"
      >
        {preview}
        {truncated ? "…" : ""}
      </pre>
    </Modal>
  );
}
