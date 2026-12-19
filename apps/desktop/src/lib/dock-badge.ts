// Set or clear the macOS Dock badge. Browser preview has no Dock badge.

import { invokeTauriCommand, isTauriRuntime } from "./backend-runtime";

export async function setDockBadge(count: number): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  try {
    await invokeTauriCommand("terminal_workspace_set_dock_badge", {
      request: { count: Math.max(0, Math.floor(count)) },
    });
  } catch {
    // Tauri command may not be installed yet in the offline ship.
    // Swallow — there's no UI affordance to surface a dock-badge
    // failure, and the panel-only fallback works fine.
  }
}
