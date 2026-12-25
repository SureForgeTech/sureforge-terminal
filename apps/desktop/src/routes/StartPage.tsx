import { useEffect } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { preloadTerminalGpuRenderer } from "../components/terminal/terminal-gpu-renderer";
import { isTauriRuntime } from "../lib/backend-runtime";
import { openStartTerminal } from "../lib/open-local-terminal";
import { useAppStore } from "../store/app-store";

/** The first screen: a shell prompt in the Mac app, the host list everywhere else. */
export function StartPage() {
  const demoModeEnabled = useAppStore((state) => state.demoModeEnabled);
  const openTerminalOnLaunch = useAppStore((state) => state.openTerminalOnLaunch);
  return isTauriRuntime() && !demoModeEnabled && openTerminalOnLaunch ? (
    <OpenTerminal />
  ) : (
    <Navigate to="/hosts" replace />
  );
}

function OpenTerminal() {
  const navigate = useNavigate();
  useEffect(() => {
    let cancelled = false;
    if (useAppStore.getState().terminalGpuRendering) preloadTerminalGpuRenderer();
    openStartTerminal().then(
      (path) => {
        if (!cancelled) navigate(path, { replace: true });
      },
      (error: unknown) => {
        console.warn("[start] could not open a terminal:", error);
        if (!cancelled) navigate("/hosts", { replace: true });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [navigate]);
  return null;
}
