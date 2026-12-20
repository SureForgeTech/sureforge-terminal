import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { attachTerminalPaneInputWiring } from "../../apps/desktop/src/components/terminal/terminal-pane-input-wiring";
import { openSessionSocket } from "../../apps/desktop/src/lib/backend-runtime";

afterEach(() => vi.unstubAllGlobals());

it("executes a real shell command from keystrokes through the native input adapter", async () => {
  const chunks: string[] = [];
  vi.stubGlobal("window", {
    __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (command: string, args: { request: { data: string } }) => {
        if (command === "plugin:event|listen") return 1;
        if (command === "terminal_workspace_open_backend_session_stream") {
          return { ok: true, streamId: "stream-1" };
        }
        if (command === "terminal_workspace_send_backend_session_stream") {
          chunks.push(args.request.data);
        }
        return { ok: true };
      },
    },
  });
  const socket = await openSessionSocket("sess-1");
  let typeKey: (key: string) => void = () => {
    throw new Error("Keyboard input handler was not attached");
  };
  attachTerminalPaneInputWiring({
    paneId: "pane-1",
    commandBufferRef: { current: "" },
    connectionStateRef: { current: "connected" },
    container: { addEventListener: vi.fn() } as unknown as HTMLDivElement,
    notifyClipboard: vi.fn(),
    requestContextMenu: vi.fn(),
    runMockCommand: vi.fn(),
    setSearchOpen: vi.fn(),
    socketRef: { current: socket },
    terminal: {
      attachCustomKeyEventHandler: vi.fn(),
      onData: (handler: typeof typeKey) => {
        typeKey = handler;
        return { dispose: vi.fn() };
      },
      onSelectionChange: vi.fn(() => ({ dispose: vi.fn() })),
    } as never,
    transportRef: { current: "localShell" },
  });
  for (const key of "printf '%s %s\\n' shell works\r") {
    typeKey(key);
  }
  const shell = spawnSync("/bin/sh", {
    cwd: tmpdir(),
    env: { PATH: "/usr/bin:/bin" },
    input: chunks.join("").replace(/\r/g, "\n"),
    encoding: "utf8",
    timeout: 3000,
  });

  expect(shell.error).toBeUndefined();
  expect(shell.stderr).toBe("");
  expect(shell.status).toBe(0);
  expect(shell.stdout).toBe("shell works\n");
});
