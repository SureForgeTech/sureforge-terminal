import { useState } from "react";
import { redactSecrets } from "../../lib/redact-secrets";
import { Modal } from "../common/Modal";

const fields = [
  { key: "task", label: "Task", empty: "", limit: 280 },
  { key: "revision", label: "Exact revision", empty: "Unknown", limit: 120 },
  { key: "files", label: "Changed files", empty: "Unreported", limit: 500 },
  { key: "tests", label: "Tests run", empty: "Unreported", limit: 400 },
  { key: "next", label: "Blocker or next action", empty: "Unreported", limit: 400 },
] as const;

type HandoffFieldKey = (typeof fields)[number]["key"];
type HandoffFields = Partial<Record<HandoffFieldKey, string>>;

/**
 * The exact text a person reviews before copying. Every line is present, so a
 * missing test result or next action is shown as unreported rather than
 * silently dropped. Secret-shaped values are masked before the preview exists.
 */
export function formatSandboxHandoff(fieldsByKey: HandoffFields): string {
  const content = fields
    .map(({ key, label, empty }) => `${label}: ${fieldsByKey[key]?.trim() || empty}`)
    .join("\n");
  return redactSecrets(content);
}

// The parent mounts this only while its Sandbox pane is on screen, so leaving
// the tab or workspace unmounts the draft and returning starts empty.
export function SandboxHandoff() {
  const [open, setOpen] = useState(false);
  const [fieldsByKey, setFieldsByKey] = useState<HandoffFields>({});
  const [preview, setPreview] = useState<string>();
  const [copyStatus, setCopyStatus] = useState("");

  const close = () => {
    setOpen(false);
    setFieldsByKey({});
    setPreview(undefined);
    setCopyStatus("");
  };

  const previewHandoff = () => {
    if (!fieldsByKey.task?.trim()) return;
    setPreview(formatSandboxHandoff(fieldsByKey));
    setCopyStatus("");
  };

  const copyPreview = async () => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(preview);
      setCopyStatus("Handoff copied.");
    } catch {
      setCopyStatus("Clipboard unavailable. You can select and copy the preview.");
    }
  };

  return (
    <>
      <button
        type="button"
        className="tw-workspace-action"
        onClick={(event) => {
          event.stopPropagation();
          setOpen(true);
        }}
      >
        Prepare handoff
      </button>
      <Modal
        open={open}
        title="Sandbox handoff"
        description={preview
          ? "Review the exact text before copying. Check for sensitive details."
          : "Enter only the details you want to share. Leave out credentials, raw prompts and full transcripts."}
        onClose={close}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="tw-workspace-action" onClick={close}>Cancel</button>
            {preview ? (
              <>
                <button
                  type="button"
                  className="tw-workspace-action"
                  onClick={() => {
                    setPreview(undefined);
                    setCopyStatus("");
                  }}
                >
                  Edit
                </button>
                <button type="button" className="tw-workspace-action" onClick={() => void copyPreview()}>
                  Copy handoff
                </button>
              </>
            ) : (
              <button
                type="button"
                className="tw-workspace-action"
                disabled={!fieldsByKey.task?.trim()}
                onClick={previewHandoff}
              >
                Preview handoff
              </button>
            )}
          </div>
        }
      >
        {preview ? (
          <>
            <textarea
              aria-label="Handoff preview"
              readOnly
              value={preview}
              rows={9}
              className="w-full rounded-control bg-slate-950 p-2 font-mono text-sm"
            />
            <p role="status" className="text-sm">{copyStatus}</p>
          </>
        ) : (
          <div className="grid gap-2">
            {fields.map(({ key, label, limit }) => (
              <label key={key} className="grid gap-1 text-sm">
                {label}
                <input
                  autoFocus={key === "task"}
                  value={fieldsByKey[key] ?? ""}
                  aria-required={key === "task"}
                  onChange={(event) => setFieldsByKey((previous) => ({ ...previous, [key]: event.target.value }))}
                  maxLength={limit}
                  className="rounded-control border border-slate-700 bg-slate-950 px-2 py-1.5"
                />
              </label>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}
