// #765: subscribes the renderer to app-control deep links from the native
// shell. The native side forwards live URLs as an event and keeps a drainable
// inbox for a cold launch; AppShell mounts this once.

import { useEffect } from "react";
import { invokeTauriCommand, isTauriRuntime } from "../lib/backend-runtime";
import { APP_CONTROL_URL_EVENT } from "../lib/tauri-events";
import {
  createAppControlReceiver,
  type AppControlUrlPayload,
} from "../lib/app-control/delivery";

export function useAppControlRequests(): void {
  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }
    let cancelled = false;
    const receiver = createAppControlReceiver({
      listen: async (handler) => {
        const { listen } = await import("@tauri-apps/api/event");
        return listen<AppControlUrlPayload>(APP_CONTROL_URL_EVENT, (event) => {
          handler(event.payload);
        });
      },
      drain: () => invokeTauriCommand("terminal_workspace_drain_app_control_urls"),
    });
    void receiver.start().catch((error: unknown) => {
      if (!cancelled) {
        console.warn("[terminal-workspace] app-control deep-link listener failed:", error);
      }
    });
    return () => {
      cancelled = true;
      receiver.stop();
    };
  }, []);
}
