import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test as base, type Page } from "@playwright/test";

const screenshotDir = join(process.cwd(), "artifacts", "e2e");
const primaryShortcutModifier = process.platform === "darwin" ? "Meta" : "Control";

export function primaryShortcut(key: string) {
  return `${primaryShortcutModifier}+${key}`;
}

export async function capture(page: Page, filename: string) {
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({
    path: join(screenshotDir, filename),
    fullPage: true,
  });
}

/**
 * Keep terminal output as page text, for a test that stubs the Mac app and reads
 * or clicks that text. The Mac app draws terminals on a canvas by default.
 */
export async function drawTerminalsAsText(page: Page) {
  await page.addInitScript(() => {
    const key = "terminal-workspace-app";
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify({ state: { terminalGpuRendering: false }, version: 6 }));
    }
  });
}

/** The details panel starts closed. */
export async function openSessionDetails(page: Page) {
  await page.getByRole("button", { name: "Show session details" }).click();
}

/**
 * Console messages we'll allow even with the strict guard. Each must be
 * justified by a comment when added — this is the project's "known-issue"
 * allowlist for renderer-side noise that is documented and tracked
 * elsewhere (linked GitHub issue or plan-doc reference).
 */
const ALLOWED_CONSOLE_PATTERNS: RegExp[] = [
  // React 19 + react-router-dom v7 emits a one-time deprecation notice
  // about future-flag opt-ins in dev builds. Tracked separately; not a
  // blocker for shipping.
  /React Router/,
  // Zustand persist middleware logs hydration mismatches in strict-mode
  // remounts during dev. Harmless; production builds never see it.
  /\[zustand persist middleware\]/,
];

/**
 * Wrap every test in a console-error / page-error guard. The guard fails
 * the test if React emits a runtime warning, the renderer logs an
 * unhandled exception, or any console.error fires that's not on the
 * allowlist above. Catches regressions like missing keys in lists,
 * unhandled promise rejections, and prop-type complaints.
 *
 * Usage: `import { test, expect } from "./helpers";` instead of the
 * vanilla @playwright/test import.
 */
export const test = base.extend<{
  consoleErrorGuard: void;
  backendStatusStub: void;
}>({
  /*
   * The browser e2e suite runs only the Vite dev server (playwright.config.ts
   * `webServer`), with no preview backend behind its `/api` proxy. The preview
   * banner probes `/api/backend/status` on startup, and with nothing listening
   * on the proxy target Vite answers 502 — a real resource error the guard
   * below would rightly report. Stand in for a healthy backend on that one
   * route so the suite exercises the UI it was written for. The real backend
   * path (method, auth gate, status codes) is covered by
   * tests/integration/backend-status-probe.integration.test.ts, and the banner's
   * failure states by PreviewBanner.test.tsx.
   */
  backendStatusStub: [
    async ({ page }, use) => {
      await page.addInitScript(() => {
        const key = "terminal-workspace-demo";
        if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, "1");
      });
      await page.route("**/api/backend/status", (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })
      );
      await use();
    },
    { auto: true },
  ],
  consoleErrorGuard: [
    async ({ page }, use, testInfo) => {
      const violations: string[] = [];
      page.on("console", (message) => {
        if (message.type() !== "error") {
          return;
        }
        const text = message.text();
        if (ALLOWED_CONSOLE_PATTERNS.some((pattern) => pattern.test(text))) {
          return;
        }
        violations.push(`[console.error] ${text}`);
      });
      page.on("pageerror", (error) => {
        const text = error.message;
        if (ALLOWED_CONSOLE_PATTERNS.some((pattern) => pattern.test(text))) {
          return;
        }
        violations.push(`[pageerror] ${text}`);
      });

      await use();

      if (violations.length > 0) {
        throw new Error(
          `Renderer surfaced ${violations.length} console error(s) during ${testInfo.title}:\n` +
            violations.map((line) => `  - ${line}`).join("\n")
        );
      }
    },
    { auto: true },
  ],
});

export { expect } from "@playwright/test";
