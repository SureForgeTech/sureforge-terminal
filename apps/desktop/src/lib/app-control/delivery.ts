// #765: delivery of deep-link URLs from the native shell to the channel.
//
// The Rust shell forwards every opened `terminal-workspace://` URL as an event
// and keeps a drainable inbox so a URL that arrived at a cold launch is not
// lost before the renderer subscribes. Both paths carry a monotonically
// increasing id, which is what lets the receiver handle a URL that arrives
// through both paths without asking twice.

import { focusTab, openTab, showNotice } from "./channel";
import { parseAppControlUrl } from "./parser";
import type { AppControlOutcome } from "../../store/app-control-store";

export interface AppControlUrlPayload {
  id: number;
  url: string;
}

export interface AppControlEventSource {
  listen: (handler: (payload: AppControlUrlPayload) => void) => Promise<() => void>;
  drain: () => Promise<AppControlUrlPayload[]>;
}

export interface AppControlReceiver {
  start: () => Promise<void>;
  stop: () => void;
}

export function dispatchAppControlUrl(rawUrl: string): Promise<AppControlOutcome> {
  const parsed = parseAppControlUrl(rawUrl);
  if (!parsed.ok) {
    return Promise.resolve({ status: "rejected" });
  }
  switch (parsed.request.kind) {
    case "open":
      return openTab(rawUrl);
    case "focus":
      return focusTab(rawUrl);
    case "notice":
      return showNotice(rawUrl);
  }
}

function isPayload(value: unknown): value is AppControlUrlPayload {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as { id?: unknown; url?: unknown };
  return (
    typeof candidate.id === "number" &&
    Number.isSafeInteger(candidate.id) &&
    candidate.id >= 0 &&
    typeof candidate.url === "string"
  );
}

export function createAppControlReceiver(source: AppControlEventSource): AppControlReceiver {
  const seen = new Set<number>();
  let unlisten: (() => void) | undefined;
  let started = false;
  let stopped = false;

  const remember = (id: number) => {
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    if (seen.size > 1024) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) {
        seen.delete(oldest);
      }
    }
    return true;
  };

  const handle = (payload: unknown) => {
    if (stopped || !isPayload(payload) || !remember(payload.id)) {
      return;
    }
    void dispatchAppControlUrl(payload.url);
  };

  return {
    start: async () => {
      if (started) {
        return;
      }
      started = true;
      const dispose = await source.listen(handle);
      if (stopped) {
        dispose();
        return;
      }
      unlisten = dispose;
      const queued = await source.drain();
      if (stopped || !Array.isArray(queued)) {
        // A native stub or a failed command can answer with no list at all;
        // there is then nothing to deliver and the live listener still works.
        return;
      }
      for (const payload of queued) {
        handle(payload);
      }
    },
    stop: () => {
      stopped = true;
      unlisten?.();
      unlisten = undefined;
    },
  };
}
