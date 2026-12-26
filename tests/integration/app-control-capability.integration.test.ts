// #765: the app-control channel is a capability boundary, not just a filter.
//
// The design (docs/design/app-control.md, "What is never allowed") requires
// that sending input to a session, reading output or history, and reading
// vault data are absent from this module's surface rather than filtered at
// runtime. These are source-level assertions in the spirit of
// capabilities.integration.test.ts: they read the files a future change would
// have to touch to add such a path.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as channel from "../../apps/desktop/src/lib/app-control/channel";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const APP_CONTROL_DIR = join(ROOT, "apps/desktop/src/lib/app-control");
const RENDERER_DIR = join(ROOT, "apps/desktop/src");
const APP_CONTROL_STORE = join(RENDERER_DIR, "store/app-control-store.ts");

// #768: every renderer module that may use the app-control store, with the
// protected names it may mention. Anything that presents, approves or shows a
// request outside this list would be a way around the confirmation.
const GATE = join(APP_CONTROL_DIR, "gate.ts");
const DIALOG = join(RENDERER_DIR, "components/common/AppControlDialog.tsx");
const STORE_USERS: Record<string, string[]> = {
  [GATE]: ["presentRequest", "setNotice"],
  [DIALOG]: ["approvePendingRequest"],
  // Imports a type only.
  [join(APP_CONTROL_DIR, "delivery.ts")]: [],
  // Reads and dismisses notices.
  [join(RENDERER_DIR, "components/terminal/TerminalWorkspace.tsx")]: [],
};
const PROTECTED_STORE_USE = ["presentRequest", "approvePendingRequest", "setNotice", "setState"];

/** Uses of the app-control store that would go around the gate or the dialog. */
function findStoreBypasses(sources: Array<{ file: string; source: string }>): string[] {
  return sources.flatMap(({ file, source }) => {
    if (file === APP_CONTROL_STORE || !source.includes("app-control-store")) {
      return [];
    }
    const allowed = STORE_USERS[file];
    if (!allowed) {
      return [`${file} imports the app-control store`];
    }
    const words = new Set(source.match(/\w+/g));
    return PROTECTED_STORE_USE.filter((name) => !allowed.includes(name) && words.has(name)).map(
      (name) => `${file} uses ${name}`
    );
  });
}

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      return listSourceFiles(path);
    }
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

function readSources(files: string[]): Array<{ file: string; source: string }> {
  return files.map((file) => ({ file, source: readFileSync(file, "utf8") }));
}

describe("app-control capability surface", () => {
  it("exports exactly openTab, focusTab and showNotice", () => {
    expect(Object.keys(channel).sort()).toEqual(["focusTab", "openTab", "showNotice"]);
  });

  it("routes every exported function through the confirmation gate", () => {
    const { source } = readSources([join(APP_CONTROL_DIR, "channel.ts")])[0];
    const exportedBodies = source.split("export function").slice(1);
    expect(exportedBodies).toHaveLength(3);
    for (const body of exportedBodies) {
      expect(body).toContain("submitAppControlRequest(");
    }
  });

  it("never reaches a session-input, output, history or vault API", () => {
    const forbidden = [
      // Session input and output paths.
      "sendData",
      "writeToPty",
      "write_pty",
      "send_backend_session_stream",
      "queuePaneCommand",
      "appendCommandOutput",
      "commandHistory",
      // Vault and credential stores.
      "keys-store",
      "identities-store",
      "known-hosts-store",
      "connection-secrets-store",
      "vault-sync",
      "native-secrets",
      // Persistence reaches the same data outside the stores.
      "lib/persistence",
      "plugin-sql",
      // Clipboard is read access too.
      "navigator.clipboard.read",
    ];
    const sources = readSources([...listSourceFiles(APP_CONTROL_DIR), APP_CONTROL_STORE]);
    for (const { file, source } of sources) {
      for (const path of forbidden) {
        expect(source, `${file} must not reach ${path}`).not.toContain(path);
      }
    }
  });

  it("keeps the only path to a session action in the gate", () => {
    // A helper that opened a tab or wrote a notice directly would be a bypass
    // even if nothing exported it yet. Everything under app-control must go
    // through gate.ts for that.
    const directActions =
      /openSession\(|duplicateSession\(|selectTab\(|setNotice\(|launchHostSession\(/;
    const offenders = readSources(listSourceFiles(APP_CONTROL_DIR)).filter(
      ({ file, source }) => !file.endsWith("/gate.ts") && directActions.test(source)
    );
    expect(offenders.map(({ file }) => file)).toEqual([]);
  });

  it("lets only the gate and the dialog use the store's request functions (#768)", () => {
    expect(findStoreBypasses(readSources(listSourceFiles(RENDERER_DIR)))).toEqual([]);
  });

  it("notices a module that would go around the confirmation (#768)", () => {
    const store = 'import { useAppControlStore } from "../store/app-control-store";\n';
    const other = join(RENDERER_DIR, "hooks/useOther.ts");
    const approve = `${store}useAppControlStore.getState().approvePendingRequest();`;
    expect(findStoreBypasses([{ file: other, source: approve }])).toEqual([
      `${other} imports the app-control store`,
    ]);
    // The gate asks and the dialog answers; neither may do the other's part.
    expect(findStoreBypasses([{ file: GATE, source: approve }])).toEqual([
      `${GATE} uses approvePendingRequest`,
    ]);
    const present = `${store}useAppControlStore.setState({ pending }); presentRequest(pending);`;
    expect(findStoreBypasses([{ file: DIALOG, source: present }])).toEqual([
      `${DIALOG} uses presentRequest`,
      `${DIALOG} uses setState`,
    ]);
  });
});
