// #765: the app-control actions live outside React, so they reach the router
// through this tiny registry registered by AppShell. When no router is mounted
// (unit tests, browser preview without a route), the store action still runs
// and only the navigation is skipped.

type AppControlNavigator = (path: string) => void;

let navigator: AppControlNavigator | null = null;

export function setAppControlNavigator(next: AppControlNavigator | null): void {
  navigator = next;
}

export function navigateToSessionTab(tabId: string): void {
  navigator?.(`/sessions?tabId=${encodeURIComponent(tabId)}`);
}
