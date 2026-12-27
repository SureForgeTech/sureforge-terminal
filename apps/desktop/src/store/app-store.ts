import { restorePanelWidth, SESSION_DETAILS_WIDTH, SIDEBAR_WIDTH } from "../lib/panel-widths";
import { forgetPaletteOpener, rememberPaletteOpener } from "../lib/palette-focus";
import { demoWorkspace } from "../lib/demo-workspace";
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { createMigratingLocalStorage } from "../lib/persistence";
import { isTauriRuntime } from "../lib/backend-runtime";
import type { UpdateCheckResult } from "../lib/auto-update";
import {
  DEFAULT_TERMINAL_THEME,
  isKnownTheme,
  type TerminalThemeName,
} from "../lib/terminal-themes";
import {
  DEFAULT_TERMINAL_FONT,
  DEFAULT_TERMINAL_FONT_SIZE,
  isKnownTerminalFont,
  resolveTerminalFontSize,
  type TerminalFontName,
} from "../lib/terminal-fonts";

type WorkspaceDensity = "compact" | "comfortable";
/**
 * T20: app-shell theme. "system" follows prefers-color-scheme in
 * real time; "light" / "dark" override.
 */
type AppShellTheme = "system" | "light" | "dark";

interface AppState {
  hostSearch: string;
  commandPaletteOpen: boolean;
  cheatsheetOpen: boolean;
  workspaceDensity: WorkspaceDensity;
  sidebarCollapsed: boolean;
  sidebarWidth: number | null;
  sessionDetailsOpen: boolean | null;
  sessionDetailsWidth: number | null;
  sectionShortcutsEnabled: boolean;
  demoModeEnabled: boolean;
  terminalTheme: TerminalThemeName;
  /**
   * The terminal's font family and size. The parity matrix named the font
   * picker as the last of the shell-preference gaps: the terminal had one
   * hard-coded family and one hard-coded size.
   */
  terminalFont: TerminalFontName;
  terminalFontSize: number;
  /** #510: xterm's screenReaderMode for every terminal. Off by default. */
  terminalScreenReaderMode: boolean;
  /** Draw terminals with the graphics chip in the Mac app. On by default. */
  terminalGpuRendering: boolean;
  /** Start the Mac app at a shell prompt instead of the host list. On by default. */
  openTerminalOnLaunch: boolean;
  /**
   * #755: ask before a paste that could run by itself (control characters, a
   * line break without bracketed paste, or a line break while broadcasting).
   */
  askBeforeRiskyPaste: boolean;
  /**
   * #765: let other apps ask Terminal to open or focus a tab via a
   * `terminal-workspace://` URL. Off by default: a fresh install ignores every
   * request until the person turns this on.
   */
  appControlEnabled: boolean;
  /**
   * Mask the secrets in the command output the session history keeps.
   *
   * The history persists a preview of what a command printed, and a command
   * that prints a token leaves it in the local storage the history is written
   * to. On by default: the preview is evidence, and the secret is not.
   */
  redactCommandOutput: boolean;
  vaultId: string;
  deviceId: string;
  lastAppliedSnapshotId: string | null;
  /**
   * One-shot onboarding flags. Persisted so the surfaces only render on
   * first run. See T03 (import-SSH callout) and T05 (first-run mini-tour).
   */
  sawImportCallout: boolean;
  sawFirstRunTour: boolean;
  /**
   * T20: app shell theme (system / light / dark). Default "system".
   */
  appShellTheme: AppShellTheme;
  /**
   * T17 / T18 / T19: opt-in toggles for the OS-integration polish.
   * Default false in browser preview; default true in Tauri ship
   * (set by the migrate fn).
   */
  notificationsEnabled: boolean;
  dockBadgeEnabled: boolean;
  autoUpdateCheckOnLaunch: boolean;
  offlineMode: boolean;
  /**
   * #97: result of the most-recent update check (transient — re-derived each
   * launch, not persisted) and the version the user has dismissed (persisted
   * per-version so the banner doesn't nag between releases).
   */
  updateResult: UpdateCheckResult | null;
  dismissedUpdateVersion: string | null;
  setHostSearch: (search: string) => void;
  openCommandPalette: () => void;
  closeCommandPalette: () => void;
  /**
   * #726: closes the palette because the person dismissed it — Escape, or a
   * click outside — and keeps the remembered opener, so the keyboard can go
   * back where it came from. A palette closed by a choice keeps today's
   * behaviour: the new place takes the keyboard.
   */
  dismissCommandPalette: () => void;
  openCheatsheet: () => void;
  closeCheatsheet: () => void;
  setWorkspaceDensity: (density: WorkspaceDensity) => void;
  terminalFocus: boolean;
  setTerminalFocus: (focused: boolean) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setSessionDetailsWidth: (width: number) => void;
  setSessionDetailsOpen: (open: boolean) => void;
  setSectionShortcutsEnabled: (enabled: boolean) => void;
  setTerminalTheme: (theme: TerminalThemeName) => void;
  setTerminalFont: (font: TerminalFontName) => void;
  setTerminalFontSize: (size: number) => void;
  setTerminalScreenReaderMode: (enabled: boolean) => void;
  setTerminalGpuRendering: (enabled: boolean) => void;
  setOpenTerminalOnLaunch: (enabled: boolean) => void;
  setAskBeforeRiskyPaste: (enabled: boolean) => void;
  setAppControlEnabled: (enabled: boolean) => void;
  setRedactCommandOutput: (enabled: boolean) => void;
  setVaultId: (vaultId: string) => void;
  setLastAppliedSnapshotId: (snapshotId: string | null) => void;
  markImportCalloutSeen: () => void;
  markFirstRunTourSeen: () => void;
  /** #UX-2: re-show the one-shot first-run tour (Settings affordance). */
  replayFirstRunTour: () => void;
  setAppShellTheme: (theme: AppShellTheme) => void;
  setNotificationsEnabled: (enabled: boolean) => void;
  setDockBadgeEnabled: (enabled: boolean) => void;
  setAutoUpdateCheckOnLaunch: (enabled: boolean) => void;
  setOfflineMode: (offlineMode: boolean) => void;
  setUpdateResult: (result: UpdateCheckResult | null) => void;
  /** Result of a check the user asked for: shows its update even if dismissed earlier. */
  setRequestedUpdateResult: (result: UpdateCheckResult) => void;
  dismissUpdate: () => void;
}

const fallbackStorage: StateStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

interface PersistedAppState {
  sectionShortcutsEnabled: boolean;
  workspaceDensity: WorkspaceDensity;
  sidebarCollapsed: boolean;
  sidebarWidth: number | null;
  sessionDetailsOpen: boolean | null;
  sessionDetailsWidth: number | null;
  terminalTheme: TerminalThemeName;
  /**
   * The terminal's font family and size. The parity matrix named the font
   * picker as the last of the shell-preference gaps: the terminal had one
   * hard-coded family and one hard-coded size.
   */
  terminalFont: TerminalFontName;
  terminalFontSize: number;
  /** #510: xterm's screenReaderMode for every terminal. Off by default. */
  terminalScreenReaderMode: boolean;
  terminalGpuRendering: boolean;
  openTerminalOnLaunch: boolean;
  askBeforeRiskyPaste: boolean;
  appControlEnabled: boolean;
  /**
   * Mask the secrets in the command output the session history keeps.
   *
   * The history persists a preview of what a command printed, and a command
   * that prints a token leaves it in the local storage the history is written
   * to. On by default: the preview is evidence, and the secret is not.
   */
  redactCommandOutput: boolean;
  vaultId: string;
  deviceId: string;
  lastAppliedSnapshotId: string | null;
  sawImportCallout: boolean;
  sawFirstRunTour: boolean;
  appShellTheme: AppShellTheme;
  notificationsEnabled: boolean;
  dockBadgeEnabled: boolean;
  autoUpdateCheckOnLaunch: boolean;
  offlineMode: boolean;
  dismissedUpdateVersion: string | null;
}

function createPersistentId() {
  return crypto.randomUUID();
}

/**
 * Single source of truth for the persisted-state shape used by both
 * `partialize` (write path) and `migrate` (read path on schema bump).
 * Pass whatever the persisted payload carries; missing fields fall
 * back to runtime-appropriate defaults (browser preview opts out of
 * the OS-integration toggles; the Tauri ship opts in).
 *
 * Per-version overrides in `migrate` layer on top of this — they only
 * need to override the handful of fields that need different
 * historical-aware values, not re-state the full shape.
 *
 * Exported for unit-test coverage.
 */
export function buildBaselineDefaults(state: Partial<PersistedAppState>): PersistedAppState {
  const safeTerminalTheme = isKnownTheme(state.terminalTheme)
    ? state.terminalTheme
    : DEFAULT_TERMINAL_THEME;
  return {
    workspaceDensity: state.workspaceDensity ?? "compact",
    sidebarCollapsed: state.sidebarCollapsed ?? false,
    sidebarWidth: restorePanelWidth(state.sidebarWidth, SIDEBAR_WIDTH),
    sessionDetailsOpen: state.sessionDetailsOpen ?? null,
    sessionDetailsWidth: restorePanelWidth(state.sessionDetailsWidth, SESSION_DETAILS_WIDTH),
    sectionShortcutsEnabled: state.sectionShortcutsEnabled ?? true,
    terminalTheme: safeTerminalTheme,
    terminalFont: isKnownTerminalFont(state.terminalFont) ? state.terminalFont : DEFAULT_TERMINAL_FONT,
    terminalFontSize: resolveTerminalFontSize(state.terminalFontSize ?? DEFAULT_TERMINAL_FONT_SIZE),
    terminalScreenReaderMode: state.terminalScreenReaderMode ?? false,
    terminalGpuRendering: state.terminalGpuRendering ?? true,
    openTerminalOnLaunch: state.openTerminalOnLaunch ?? true,
    askBeforeRiskyPaste: state.askBeforeRiskyPaste ?? true,
    // #765: off by default on every install, new or upgraded.
    appControlEnabled: typeof state.appControlEnabled === "boolean" ? state.appControlEnabled : false,
    // On by default: the output preview is evidence, and a secret in it is
    // not something the history should keep.
    redactCommandOutput: state.redactCommandOutput ?? true,
    vaultId: state.vaultId ?? createPersistentId(),
    deviceId: state.deviceId ?? createPersistentId(),
    lastAppliedSnapshotId: state.lastAppliedSnapshotId ?? null,
    sawImportCallout: state.sawImportCallout ?? false,
    sawFirstRunTour: state.sawFirstRunTour ?? false,
    appShellTheme: state.appShellTheme ?? "system",
    notificationsEnabled: state.notificationsEnabled ?? isTauriRuntime(),
    dockBadgeEnabled: state.dockBadgeEnabled ?? isTauriRuntime(),
    autoUpdateCheckOnLaunch: state.autoUpdateCheckOnLaunch ?? isTauriRuntime(),
    offlineMode: state.offlineMode ?? false,
    dismissedUpdateVersion: state.dismissedUpdateVersion ?? null,
  };
}

/**
 * Read-side migration: take a payload from any prior persisted
 * version + the version number, return the v6 shape. Exported for
 * unit-test coverage.
 *
 * Audit pickup: the prior shape had four near-identical return blocks
 * (14 fields each) differing only in a handful of per-version
 * overrides. Build a single baseline from whatever the persisted
 * payload happens to carry, then layer the historical-aware
 * overrides on top.
 */
export function migrateAppState(
  persistedState: unknown,
  version: number
): PersistedAppState {
  const state = (persistedState ?? {}) as Partial<PersistedAppState>;
  const baseline = buildBaselineDefaults(state);

  if (version < 1) {
    // Pre-v1 users have already learned the app.
    return {
      ...baseline,
      sawImportCallout: true,
      sawFirstRunTour: true,
    };
  }
  if (version < 5) {
    // v4 → v5: introduced the onboarding one-shots. Treat upgrade
    // users as if they've already dismissed them so we don't pop
    // callouts at someone who has used the app for months.
    return {
      ...baseline,
      sawImportCallout: true,
      sawFirstRunTour: true,
    };
  }
  // v5 → v6 and v6 → current: baseline defaults already encode the
  // right behavior (Tauri ship opts into the OS-integration toggles,
  // browser preview opts out).
  return baseline;
}

function hasOpenModal(): boolean {
  return typeof document !== "undefined" && document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      hostSearch: "",
      commandPaletteOpen: false,
      cheatsheetOpen: false,
      workspaceDensity: "compact",
      sidebarCollapsed: false,
      sidebarWidth: null,
      sessionDetailsOpen: null,
      sessionDetailsWidth: null,
      terminalFocus: false,
      sectionShortcutsEnabled: true,
      demoModeEnabled: demoWorkspace,
      terminalTheme: DEFAULT_TERMINAL_THEME,
      terminalFont: DEFAULT_TERMINAL_FONT,
      terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
      terminalScreenReaderMode: false,
      terminalGpuRendering: true,
      openTerminalOnLaunch: true,
      askBeforeRiskyPaste: true,
      appControlEnabled: false,
      redactCommandOutput: true,
      vaultId: createPersistentId(),
      deviceId: createPersistentId(),
      lastAppliedSnapshotId: null,
      sawImportCallout: false,
      sawFirstRunTour: false,
      appShellTheme: "system",
      notificationsEnabled: false,
      dockBadgeEnabled: false,
      // A new install never runs `migrate`, so the Mac app's default has to be
      // set here too. Browser preview has no updater and stays off.
      autoUpdateCheckOnLaunch: isTauriRuntime(),
      offlineMode: false,
      updateResult: null,
      dismissedUpdateVersion: null,
      setHostSearch: (hostSearch) => set({ hostSearch }),
      openCommandPalette: () => {
        // #726: the palette takes the keyboard for its search field, so the
        // element that has it now is remembered — the terminal pane that had
        // it, or whatever else the palette was opened from.
        if (hasOpenModal()) return;
        rememberPaletteOpener();
        set({ commandPaletteOpen: true });
      },
      closeCommandPalette: () => {
        forgetPaletteOpener();
        set({ commandPaletteOpen: false });
      },
      dismissCommandPalette: () => {
        // #726: a dismissal keeps the remembered opener, so the focus hook
        // can give the keyboard back once the palette is gone. A palette
        // closed by a choice forgets it: the new place takes the keyboard.
        if (!get().commandPaletteOpen) return;
        set({ commandPaletteOpen: false });
      },
      openCheatsheet: () => {
        if (!hasOpenModal()) set({ cheatsheetOpen: true });
      },
      closeCheatsheet: () => set({ cheatsheetOpen: false }),
      setWorkspaceDensity: (workspaceDensity) => set({ workspaceDensity }),
      setTerminalFocus: (terminalFocus) => set({ terminalFocus }),
      setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
      setSidebarWidth: (width) => set({ sidebarWidth: restorePanelWidth(width, SIDEBAR_WIDTH) }),
      setSessionDetailsWidth: (width) => set({ sessionDetailsWidth: restorePanelWidth(width, SESSION_DETAILS_WIDTH) }),
      setSessionDetailsOpen: (sessionDetailsOpen) => set({ sessionDetailsOpen }),
      setSectionShortcutsEnabled: (sectionShortcutsEnabled) => set({ sectionShortcutsEnabled }),
      setTerminalTheme: (terminalTheme) =>
        set({
          terminalTheme: isKnownTheme(terminalTheme) ? terminalTheme : DEFAULT_TERMINAL_THEME,
        }),
      setTerminalFont: (terminalFont) =>
        set({ terminalFont: isKnownTerminalFont(terminalFont) ? terminalFont : DEFAULT_TERMINAL_FONT }),
      setTerminalFontSize: (terminalFontSize) => set({ terminalFontSize: resolveTerminalFontSize(terminalFontSize) }),
      setTerminalScreenReaderMode: (terminalScreenReaderMode) => set({ terminalScreenReaderMode }),
      setTerminalGpuRendering: (terminalGpuRendering) => set({ terminalGpuRendering }),
      setOpenTerminalOnLaunch: (openTerminalOnLaunch) => set({ openTerminalOnLaunch }),
      setAskBeforeRiskyPaste: (askBeforeRiskyPaste) => set({ askBeforeRiskyPaste }),
      setAppControlEnabled: (appControlEnabled) => set({ appControlEnabled }),
      setRedactCommandOutput: (redactCommandOutput) => set({ redactCommandOutput }),
      setVaultId: (vaultId) => set({ vaultId }),
      setLastAppliedSnapshotId: (lastAppliedSnapshotId) => set({ lastAppliedSnapshotId }),
      markImportCalloutSeen: () => set({ sawImportCallout: true }),
      markFirstRunTourSeen: () => set({ sawFirstRunTour: true }),
      replayFirstRunTour: () => set({ sawFirstRunTour: false }),
      setAppShellTheme: (appShellTheme) => set({ appShellTheme }),
      setNotificationsEnabled: (notificationsEnabled) => set({ notificationsEnabled }),
      setDockBadgeEnabled: (dockBadgeEnabled) => set({ dockBadgeEnabled }),
      setAutoUpdateCheckOnLaunch: (autoUpdateCheckOnLaunch) =>
        set({ autoUpdateCheckOnLaunch }),
      setOfflineMode: (offlineMode) => set({ offlineMode }),
      setUpdateResult: (updateResult) => set({ updateResult }),
      setRequestedUpdateResult: (updateResult) =>
        set(updateResult.available ? { updateResult, dismissedUpdateVersion: null } : { updateResult }),
      dismissUpdate: () =>
        set((state) =>
          state.updateResult?.version
            ? { dismissedUpdateVersion: state.updateResult.version }
            : {}
        ),
    }),
    {
      name: "terminal-workspace-app",
      version: 6,
      storage: createJSONStorage(() =>
        typeof window === "undefined" ? fallbackStorage : createMigratingLocalStorage()
      ),
      partialize: (state): PersistedAppState => ({
        workspaceDensity: state.workspaceDensity,
        sidebarCollapsed: state.sidebarCollapsed,
        sidebarWidth: state.sidebarWidth,
        sessionDetailsOpen: state.sessionDetailsOpen,
        sessionDetailsWidth: state.sessionDetailsWidth,
        sectionShortcutsEnabled: state.sectionShortcutsEnabled,
        terminalTheme: state.terminalTheme,
        terminalFont: state.terminalFont,
        terminalFontSize: state.terminalFontSize,
        terminalScreenReaderMode: state.terminalScreenReaderMode,
        terminalGpuRendering: state.terminalGpuRendering,
        openTerminalOnLaunch: state.openTerminalOnLaunch,
        askBeforeRiskyPaste: state.askBeforeRiskyPaste,
        appControlEnabled: state.appControlEnabled,
        redactCommandOutput: state.redactCommandOutput,
        vaultId: state.vaultId,
        deviceId: state.deviceId,
        lastAppliedSnapshotId: state.lastAppliedSnapshotId,
        sawImportCallout: state.sawImportCallout,
        sawFirstRunTour: state.sawFirstRunTour,
        appShellTheme: state.appShellTheme,
        notificationsEnabled: state.notificationsEnabled,
        dockBadgeEnabled: state.dockBadgeEnabled,
        autoUpdateCheckOnLaunch: state.autoUpdateCheckOnLaunch,
        offlineMode: state.offlineMode,
        dismissedUpdateVersion: state.dismissedUpdateVersion,
      }),
      migrate: migrateAppState,
      merge: (persisted, current) => ({
        ...current,
        ...(persisted as Partial<PersistedAppState>),
        demoModeEnabled: current.demoModeEnabled,
      }),
    }
  )
);

export function isDemoModeEnabled() {
  return useAppStore.getState().demoModeEnabled;
}

/**
 * #97: the update banner shows only when the most-recent check found an
 * available, versioned update that the user hasn't already dismissed. Pure so
 * the visibility rule is unit-testable independent of any working updater.
 */
export function shouldShowUpdateBanner(
  updateResult: UpdateCheckResult | null,
  dismissedUpdateVersion: string | null
): boolean {
  return Boolean(
    updateResult?.available &&
      updateResult.version &&
      updateResult.version !== dismissedUpdateVersion
  );
}
