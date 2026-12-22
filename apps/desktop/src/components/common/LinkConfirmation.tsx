import { useEffect, useRef, useState } from "react";
import { openTerminalLink, type TerminalLink } from "../../lib/terminal-link";
import { Modal } from "./Modal";

// The dialog covers the terminal, so a remote program can place a link where
// the open button will appear. The button stays off for longer than a
// double-click, so the click that raised the dialog cannot also accept it.
export const OPEN_DELAY_MS = 800;

interface LinkConfirmationProps {
  link: TerminalLink;
  onClose: () => void;
}

/** Shown before a link from terminal output opens. Cancel opens nothing. */
export function LinkConfirmation({ link, onClose }: LinkConfirmationProps) {
  const [failed, setFailed] = useState(false);
  const [opening, setOpening] = useState(false);
  const [ready, setReady] = useState(false);
  const shown = useRef(true);

  useEffect(() => {
    shown.current = true;
    const timer = window.setTimeout(() => setReady(true), OPEN_DELAY_MS);
    return () => {
      shown.current = false;
      window.clearTimeout(timer);
    };
  }, []);

  const open = async () => {
    setFailed(false);
    setOpening(true);
    try {
      await openTerminalLink(link);
      // Closed while it was opening: a newer dialog may be showing by now.
      if (shown.current) onClose();
    } catch {
      setFailed(true);
      setOpening(false);
    }
  };

  return (
    <Modal
      open
      title="Open this link?"
      description="It came from the terminal, and the text you clicked may not match the address."
      onClose={onClose}
      className="max-w-2xl"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            autoFocus
            onClick={onClose}
            className="rounded-2xl border border-slate-700 px-4 py-2 text-sm text-slate-300 transition hover:border-slate-500 hover:text-white"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!ready || opening}
            onClick={(event) => {
              if (event.detail <= 1) void open();
            }}
            className="rounded-2xl bg-emerald-400 px-4 py-2 text-sm font-medium text-slate-950 transition hover:bg-emerald-300 disabled:opacity-40"
          >
            Open in browser
          </button>
        </div>
      }
    >
      <p className="text-sm text-slate-300">
        Site: <strong className="break-all text-slate-50">{link.host}</strong>
      </p>
      <pre
        aria-label="Link address"
        className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xl border border-slate-700 bg-slate-950/80 px-3 py-2 font-mono text-[12px] leading-5 text-slate-100"
      >
        {link.address}
      </pre>
      {failed ? (
        <p role="alert" className="mt-3 text-sm text-amber-100">
          The link could not be opened.
        </p>
      ) : null}
    </Modal>
  );
}
