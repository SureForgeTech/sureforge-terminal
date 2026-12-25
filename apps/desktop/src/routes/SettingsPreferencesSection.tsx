import { useState, type CSSProperties, type ReactNode } from "react";
import { checkForUpdates } from "../lib/auto-update";
import { isTauriRuntime } from "../lib/backend-runtime";
import { navigationItems } from "../lib/navigation";
import { formatPrimaryShortcut } from "../lib/shortcuts";
import { useAppStore } from "../store/app-store";
import { listTerminalThemeOptions, resolveTerminalTheme } from "../lib/terminal-themes";
import { listTerminalFontOptions, TERMINAL_FONT_SIZES } from "../lib/terminal-fonts";
import { errorMessageFromUnknown } from "../lib/error-message";

export function SettingsPreferencesSection() {
  const nativeRuntime = isTauriRuntime();
  const workspaceDensity = useAppStore((state) => state.workspaceDensity);
  const setWorkspaceDensity = useAppStore((state) => state.setWorkspaceDensity);
  const sectionShortcutsEnabled = useAppStore((state) => state.sectionShortcutsEnabled);
  const setSectionShortcutsEnabled = useAppStore((state) => state.setSectionShortcutsEnabled);
  const replayFirstRunTour = useAppStore((state) => state.replayFirstRunTour);
  const demoModeEnabled = useAppStore((state) => state.demoModeEnabled);
  const terminalTheme = useAppStore((state) => state.terminalTheme);
  const setTerminalTheme = useAppStore((state) => state.setTerminalTheme);
  const terminalThemeOptions = listTerminalThemeOptions();
  const terminalScreenReaderMode = useAppStore((state) => state.terminalScreenReaderMode);
  const setTerminalScreenReaderMode = useAppStore((state) => state.setTerminalScreenReaderMode);
  const terminalGpuRendering = useAppStore((state) => state.terminalGpuRendering);
  const setTerminalGpuRendering = useAppStore((state) => state.setTerminalGpuRendering);
  const openTerminalOnLaunch = useAppStore((state) => state.openTerminalOnLaunch);
  const setOpenTerminalOnLaunch = useAppStore((state) => state.setOpenTerminalOnLaunch);
  const redactCommandOutput = useAppStore((state) => state.redactCommandOutput);
  const setRedactCommandOutput = useAppStore((state) => state.setRedactCommandOutput);
  const askBeforeRiskyPaste = useAppStore((state) => state.askBeforeRiskyPaste);
  const setAskBeforeRiskyPaste = useAppStore((state) => state.setAskBeforeRiskyPaste);
  const appControlEnabled = useAppStore((state) => state.appControlEnabled);
  const setAppControlEnabled = useAppStore((state) => state.setAppControlEnabled);
  const terminalFont = useAppStore((state) => state.terminalFont);
  const setTerminalFont = useAppStore((state) => state.setTerminalFont);
  const terminalFontSize = useAppStore((state) => state.terminalFontSize);
  const setTerminalFontSize = useAppStore((state) => state.setTerminalFontSize);
  const terminalFontOptions = listTerminalFontOptions();
  // T17-T20 polish toggles.
  const appShellTheme = useAppStore((state) => state.appShellTheme);
  const setAppShellTheme = useAppStore((state) => state.setAppShellTheme);
  const notificationsEnabled = useAppStore((state) => state.notificationsEnabled);
  const setNotificationsEnabled = useAppStore((state) => state.setNotificationsEnabled);
  const dockBadgeEnabled = useAppStore((state) => state.dockBadgeEnabled);
  const setDockBadgeEnabled = useAppStore((state) => state.setDockBadgeEnabled);
  const autoUpdateCheckOnLaunch = useAppStore((state) => state.autoUpdateCheckOnLaunch);
  const setAutoUpdateCheckOnLaunch = useAppStore((state) => state.setAutoUpdateCheckOnLaunch);
  const offlineMode = useAppStore((state) => state.offlineMode);
  const setOfflineMode = useAppStore((state) => state.setOfflineMode);
  const setRequestedUpdateResult = useAppStore((state) => state.setRequestedUpdateResult);
  // T19 audit fix: manual check button status. null = idle (button
  // text shown by default); string = last result.
  const [updateCheckStatus, setUpdateCheckStatus] = useState<string | null>(null);

  const fontPreview = terminalFontOptions.find((option) => option.name === terminalFont);
  const lightPreview = resolveTerminalTheme(terminalTheme, "light").entry.palette;
  const darkPreview = resolveTerminalTheme(terminalTheme, "dark").entry.palette;
  const fontSizes = [...new Set([...TERMINAL_FONT_SIZES, terminalFontSize])].sort((a, b) => a - b);

  async function checkForUpdate() {
    setUpdateCheckStatus("Checking…");
    try {
      const result = await checkForUpdates();
      // The banner at the top of the window holds the install button.
      if (result) setRequestedUpdateResult(result);
      setUpdateCheckStatus(
        !result ? "Update checks are available in the Mac app."
          : result.available ? `Update ${result.version ?? ""} available.`
            : "You’re on the latest version."
      );
    } catch (error) {
      setUpdateCheckStatus(errorMessageFromUnknown(error));
    }
  }

  return (
    <>
      <section className="settings-section" aria-labelledby="settings-appearance">
        <h2 id="settings-appearance" tabIndex={-1}>App appearance</h2>
        <PreferenceRow title="App appearance">
          <div role="radiogroup" aria-label="App shell theme" className="settings-segments">
            {(["system", "light", "dark"] as const).map((option) => (
              <label key={option} className="capitalize">
                <input
                  className="sr-only"
                  type="radio"
                  name="app-shell-theme"
                  checked={appShellTheme === option}
                  aria-label={`App shell theme ${option}`}
                  onChange={() => setAppShellTheme(option)}
                />
                <span>{option}</span>
              </label>
            ))}
          </div>
        </PreferenceRow>
        <PreferenceRow title="Workspace density">
          <div role="group" aria-label="Workspace density" className="settings-segments">
            {(["compact", "comfortable"] as const).map((density) => (
              <button
                key={density}
                type="button"
                aria-pressed={workspaceDensity === density}
                onClick={() => setWorkspaceDensity(density)}
                className="capitalize"
              >
                {density}
              </button>
            ))}
          </div>
        </PreferenceRow>
      </section>

      <section className="settings-section" aria-labelledby="settings-terminal">
        <h2 id="settings-terminal" tabIndex={-1}>Terminal appearance</h2>
        <PreferenceRow title="Terminal font">
          <select aria-label="Terminal font" value={terminalFont} onChange={(event) => {
            const option = terminalFontOptions.find(({ name }) => name === event.currentTarget.value);
            if (option) setTerminalFont(option.name);
          }}>
            {terminalFontOptions.map((option) => <option key={option.name} value={option.name}>{option.label}</option>)}
          </select>
        </PreferenceRow>
        <PreferenceRow title="Font size">
          <select aria-label="Terminal font size" value={terminalFontSize} onChange={(event) => {
            setTerminalFontSize(Number(event.currentTarget.value));
          }}>
            {fontSizes.map((size) => <option key={size} value={size}>{size} pt</option>)}
          </select>
        </PreferenceRow>
        <PreferenceRow title="Terminal theme" description="Auto follows your system appearance.">
          <select aria-label="Terminal theme" value={terminalTheme} onChange={(event) => {
            const option = terminalThemeOptions.find(({ name }) => name === event.currentTarget.value);
            if (option) setTerminalTheme(option.name);
          }}>
            {terminalThemeOptions.map((option) => <option key={option.name} value={option.name}>{option.label}</option>)}
          </select>
        </PreferenceRow>
        <div className="settings-terminal-preview" style={{
          "--preview-bg-dark": darkPreview.background,
          "--preview-fg-dark": darkPreview.foreground,
          "--preview-accent-dark": darkPreview.cursor,
          "--preview-bg-light": lightPreview.background,
          "--preview-fg-light": lightPreview.foreground,
          "--preview-accent-light": lightPreview.cursor,
          fontFamily: fontPreview?.stack,
          fontSize: `${terminalFontSize}px`,
        } as CSSProperties} aria-label="Terminal font and theme preview">
          <span className="settings-terminal-prompt" aria-hidden="true">$ </span>ls -la
        </div>
      </section>

      <section className="settings-section" aria-labelledby="settings-behavior">
        <h2 id="settings-behavior" tabIndex={-1}>Behavior</h2>
        {nativeRuntime ? (
          <>
            <PreferenceSwitch title="Open a terminal when the app starts" description="Off starts on the host list."
              checked={openTerminalOnLaunch} onChange={setOpenTerminalOnLaunch} />
            <PreferenceSwitch title="Draw terminals with the graphics chip" description="Faster with busy output. Turn it off if text looks wrong."
              checked={terminalGpuRendering} onChange={setTerminalGpuRendering} />
          </>
        ) : null}
        <PreferenceSwitch title="Section shortcuts" description={`Jump to sections with ${formatPrimaryShortcut("1")}–${formatPrimaryShortcut(String(navigationItems.length))}.`}
          checked={sectionShortcutsEnabled} onChange={setSectionShortcutsEnabled} />
        <PreferenceSwitch title="Terminal screen reader support" description="Read terminal output through assistive technology."
          checked={terminalScreenReaderMode} onChange={setTerminalScreenReaderMode} />
        <PreferenceSwitch title="Mask secrets in saved output previews" description="Looks for passwords and tokens while saving new output previews. Commands are not masked."
          checked={redactCommandOutput} onChange={setRedactCommandOutput} />
        <PreferenceSwitch title="Ask before a paste that could run by itself" description="Shows the text first when a paste has control characters, could run a line at once, or would be broadcast to other sessions."
          checked={askBeforeRiskyPaste} onChange={setAskBeforeRiskyPaste} />
        <PreferenceSwitch title="Let other apps ask Terminal to open or focus a tab" description="Other apps on this Mac can ask to open a tab, focus an existing tab or show a notice, after you approve each request. They can never send input, run commands or read passwords, keys, history or host details."
          checked={appControlEnabled} onChange={setAppControlEnabled} />
        <PreferenceSwitch title="Native notifications" label="Enable native notifications" description="Notify me about disconnects and completed snippets in background tabs."
          checked={notificationsEnabled} onChange={setNotificationsEnabled} />
        <PreferenceSwitch title="Dock badge" label="Enable dock badge" description="Show how many tabs need you to sign in and agent sessions wait for your answer."
          checked={dockBadgeEnabled} onChange={setDockBadgeEnabled} />
        <PreferenceSwitch title="Offline mode" description="No update checks or downloads. Your own connections still work, including automatic reconnects."
          checked={offlineMode} onChange={setOfflineMode} />
        <PreferenceSwitch title="Check for updates on launch" description={offlineMode ? "Not used while Offline mode is on." : undefined}
          checked={autoUpdateCheckOnLaunch} onChange={setAutoUpdateCheckOnLaunch} disabled={offlineMode} />
        <PreferenceRow title="Updates" description={offlineMode ? "Unavailable while Offline mode is on." : updateCheckStatus ? <span role="status">{updateCheckStatus}</span> : undefined}>
          <button type="button" className="settings-button" onClick={checkForUpdate} disabled={offlineMode || updateCheckStatus === "Checking…"}>
            Check for updates
          </button>
        </PreferenceRow>
        {!nativeRuntime && !demoModeEnabled ? (
          <PreferenceRow title="Demo workspace" description={<span id="settings-demo-state">Off in this tab, which uses your own hosts. The demo opens in a new tab with sample data and simulated connections.</span>}>
            <a className="settings-button" href="/?demo=1" target="_blank" rel="noreferrer" aria-describedby="settings-demo-state">Open demo workspace</a>
          </PreferenceRow>
        ) : null}
        <PreferenceRow title="Help">
          <button type="button" className="settings-button" onClick={replayFirstRunTour}>Replay welcome tour</button>
        </PreferenceRow>
      </section>
    </>
  );
}

function PreferenceRow({ title, description, children }: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div>
        <span className="settings-label">{title}</span>
        {description && <p className="settings-description">{description}</p>}
      </div>
      <div className="settings-control">{children}</div>
    </div>
  );
}

function PreferenceSwitch({ title, label = title, description, checked, onChange, disabled = false }: {
  title: string;
  label?: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="settings-row settings-toggle">
      <span>
        <span className="settings-label">{title}</span>
        {description && <span className="settings-description">{description}</span>}
      </span>
      <input aria-label={label} type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.currentTarget.checked)} />
    </label>
  );
}
