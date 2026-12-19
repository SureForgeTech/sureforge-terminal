import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { ErrorBoundary, installGlobalRejectionHandler } from "./components/ErrorBoundary";
import { prepareWorkspace } from "./store/legacy-demo-inventory";
import "./styles/globals.css";

const queryClient = new QueryClient();

// Surface otherwise-lost promise rejections (e.g. fire-and-forget IPC calls)
// instead of letting them vanish silently.
installGlobalRejectionHandler();
void import("@tauri-apps/plugin-log")
  .then(({ attachConsole }) => attachConsole())
  .catch(() => undefined);

// Finish profile cleanup before session routes and restorers can use it.
void prepareWorkspace().catch((error) => {
  console.error("Could not prepare the saved workspace:", error);
}).finally(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </QueryClientProvider>
  );
});
