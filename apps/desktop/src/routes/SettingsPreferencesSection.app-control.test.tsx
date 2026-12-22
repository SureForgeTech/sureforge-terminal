// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "../store/app-store";
import { SettingsPreferencesSection } from "./SettingsPreferencesSection";

const initialState = useAppStore.getState();

beforeEach(() => {
  useAppStore.setState({ appControlEnabled: false });
});

afterEach(() => {
  cleanup();
  useAppStore.setState(initialState);
});

describe("Settings > app control", () => {
  it("is off by default and describes what may and may never be asked", () => {
    render(<SettingsPreferencesSection />);
    const toggle = screen.getByRole("checkbox", {
      name: "Let other apps ask Terminal to open or focus a tab",
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(/after you approve each request/)).toBeTruthy();
    expect(screen.getByText(/never send input, run commands or read passwords/)).toBeTruthy();
  });

  it("persists the choice in the app store", () => {
    render(<SettingsPreferencesSection />);
    const toggle = screen.getByRole("checkbox", {
      name: "Let other apps ask Terminal to open or focus a tab",
    });

    fireEvent.click(toggle);
    expect(useAppStore.getState().appControlEnabled).toBe(true);
    fireEvent.click(toggle);
    expect(useAppStore.getState().appControlEnabled).toBe(false);
  });
});
