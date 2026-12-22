// #765: the app-control channel.
//
// This module exports exactly three functions: openTab, focusTab and
// showNotice. Each runs the confirmation gate inside itself before touching
// any session or notice state, so there is no way to open a tab, focus a tab
// or add a notice through this channel without the person approving the exact
// request. Nothing here can send input to a session or read vault, key,
// secret or history data.

import { submitAppControlRequest } from "./gate";

export function openTab(rawUrl: string) {
  return submitAppControlRequest("open", rawUrl);
}

export function focusTab(rawUrl: string) {
  return submitAppControlRequest("focus", rawUrl);
}

export function showNotice(rawUrl: string) {
  return submitAppControlRequest("notice", rawUrl);
}
