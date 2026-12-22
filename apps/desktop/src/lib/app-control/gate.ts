// #765: the single confirmation gate for app-control requests.
//
// Every one of the three channel functions enters here. A request is parsed,
// rate limited, resolved against local state, shown verbatim behind a
// confirmation dialog, and only an explicit Allow runs the action — once.
// The gate subscribes to the Setting so turning it off cancels a pending
// prompt and ignores every later request.

import { useAppStore } from "../../store/app-store";
import {
  APP_CONTROL_DIALOG_SPACING_MS,
  useAppControlStore,
  type AppControlDisplayField,
  type AppControlOutcome,
  type AppControlRequestKind,
} from "../../store/app-control-store";
import { useSessionsStore } from "../../store/sessions-store";
import { pushToast } from "../../store/toast-store";
import { launchHostSession } from "../launch-host-session";
import { escapeForDisplay } from "./display";
import { parseAppControlUrl, type AppControlRequest } from "./parser";
import { resolveAppControlTab, resolveAppControlTarget } from "./resolve";
import { navigateToSessionTab } from "./navigation";

// Turning the Setting off cancels a prompt that is already open. The
// subscription lives here, next to the gate, so the guarantee does not depend
// on a dialog component being mounted.
useAppStore.subscribe((state, previousState) => {
  if (!state.appControlEnabled && previousState.appControlEnabled) {
    useAppControlStore.getState().cancelPendingRequest();
  }
});

function reportRequest(message: string): void {
  pushToast({ message, durationMs: 4000 });
}

function isEnabled(): boolean {
  return useAppStore.getState().appControlEnabled;
}

function isCoolingDown(): boolean {
  const { lastDialogAt } = useAppControlStore.getState();
  return lastDialogAt > 0 && Date.now() - lastDialogAt < APP_CONTROL_DIALOG_SPACING_MS;
}

interface PendingDescription {
  actionSentence: string;
  fields: AppControlDisplayField[];
  noticeText?: string;
  run: () => Promise<AppControlOutcome> | AppControlOutcome;
}

function describeOpen(request: Extract<AppControlRequest, { kind: "open" }>): PendingDescription | AppControlOutcome {
  const target = resolveAppControlTarget(request.target);
  if (!target) {
    reportRequest("Another app asked to open an unknown target. Nothing was opened.");
    return { status: "unknown-target" };
  }
  const { tabs, panes } = useSessionsStore.getState();
  const existingTab = tabs.find((tab) => tab.hostId === target.host.id);
  const hasLiveTab =
    existingTab !== undefined &&
    existingTab.paneIds.some((paneId) => {
      const state = panes[paneId]?.connectionState;
      return state === "connected" || state === "connecting";
    });
  const fields: AppControlDisplayField[] = [
    { label: "Label", value: escapeForDisplay(target.label) },
    { label: "Address", value: escapeForDisplay(target.address) },
    { label: "Protocol", value: escapeForDisplay(target.protocol) },
  ];
  return {
    actionSentence: hasLiveTab
      ? "Allow opening a tab for this target? A connected tab is already open; Terminal will switch to it."
      : "Allow opening a tab for this target? Opening the tab will start a connection.",
    fields,
    run: async () => {
      if (!isEnabled()) {
        return { status: "disabled" };
      }
      const result = await launchHostSession(target.host);
      if (!result.ok || !result.tabId) {
        return { status: "failed" };
      }
      useSessionsStore.getState().selectTab(result.tabId);
      navigateToSessionTab(result.tabId);
      return { status: "performed" };
    },
  };
}

function describeFocus(request: Extract<AppControlRequest, { kind: "focus" }>): PendingDescription | AppControlOutcome {
  const tab = resolveAppControlTab(request.tab, "focus");
  if (!tab) {
    reportRequest("Another app asked to focus a tab that is no longer open. Nothing changed.");
    return { status: "unknown-tab" };
  }
  const fields: AppControlDisplayField[] = [
    { label: "Tab", value: escapeForDisplay(tab.title) },
    { label: "Host", value: escapeForDisplay(tab.hostLabel) },
    { label: "Address", value: escapeForDisplay(tab.hostAddress) },
    { label: "Protocol", value: escapeForDisplay(tab.hostProtocol) },
  ];
  return {
    actionSentence: "Allow focusing this tab? Nothing will be typed into its session.",
    fields,
    run: () => {
      if (!isEnabled()) {
        return { status: "disabled" };
      }
      if (!useSessionsStore.getState().tabs.some((entry) => entry.id === tab.tabId)) {
        reportRequest("Another app asked to focus a tab that is no longer open. Nothing changed.");
        return { status: "unknown-tab" };
      }
      useSessionsStore.getState().selectTab(tab.tabId);
      navigateToSessionTab(tab.tabId);
      return { status: "performed" };
    },
  };
}

function describeNotice(request: Extract<AppControlRequest, { kind: "notice" }>): PendingDescription | AppControlOutcome {
  const tab = resolveAppControlTab(request.tab, "notice");
  if (!tab) {
    reportRequest("Another app asked to show a notice on a tab that is no longer open. Nothing changed.");
    return { status: "unknown-tab" };
  }
  const escapedText = escapeForDisplay(request.text);
  const fields: AppControlDisplayField[] = [
    { label: "Tab", value: escapeForDisplay(tab.title) },
    { label: "Host", value: escapeForDisplay(tab.hostLabel) },
    { label: "Address", value: escapeForDisplay(tab.hostAddress) },
    { label: "Protocol", value: escapeForDisplay(tab.hostProtocol) },
  ];
  return {
    actionSentence:
      "Allow showing a notice on this tab? The notice is informational and cannot run anything or change the session.",
    fields,
    noticeText: escapedText,
    run: () => {
      if (!isEnabled()) {
        return { status: "disabled" };
      }
      if (!useSessionsStore.getState().tabs.some((entry) => entry.id === tab.tabId)) {
        reportRequest("Another app asked to show a notice on a tab that is no longer open. Nothing changed.");
        return { status: "unknown-tab" };
      }
      useAppControlStore.getState().setNotice(tab.tabId, escapedText);
      return { status: "performed" };
    },
  };
}

function isOutcome(value: PendingDescription | AppControlOutcome): value is AppControlOutcome {
  return "status" in value;
}

export function submitAppControlRequest(
  expectedKind: AppControlRequestKind,
  rawUrl: string
): Promise<AppControlOutcome> {
  if (!isEnabled()) {
    return Promise.resolve({ status: "disabled" });
  }

  const parsed = parseAppControlUrl(rawUrl);
  if (!parsed.ok || parsed.request.kind !== expectedKind) {
    return Promise.resolve({ status: "rejected" });
  }

  const store = useAppControlStore.getState();
  if (store.pending || isCoolingDown()) {
    store.noteDroppedRequest();
    return Promise.resolve({ status: "dropped" });
  }

  let description: PendingDescription | AppControlOutcome;
  switch (parsed.request.kind) {
    case "open":
      description = describeOpen(parsed.request);
      break;
    case "focus":
      description = describeFocus(parsed.request);
      break;
    case "notice":
      description = describeNotice(parsed.request);
      break;
  }
  if (isOutcome(description)) {
    return Promise.resolve(description);
  }

  const rawDisplay = escapeForDisplay(rawUrl);
  return new Promise<AppControlOutcome>((resolve) => {
    let settled = false;
    const resolveOnce = (outcome: AppControlOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(outcome);
    };
    useAppControlStore.getState().presentRequest({
      id: crypto.randomUUID(),
      kind: parsed.request.kind,
      actionSentence: description.actionSentence,
      fields: description.fields,
      noticeText: description.noticeText,
      rawDisplay,
      createdAt: Date.now(),
      run: description.run,
      resolve: resolveOnce,
    });
  });
}
