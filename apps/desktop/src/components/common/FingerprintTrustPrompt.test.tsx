// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import type { KnownHostScanResult } from "../../lib/backend-contract";
import { useFingerprintTrustPromptStore } from "../../store/fingerprint-trust-prompt-store";
import { FingerprintTrustPrompt } from "./FingerprintTrustPrompt";

describe("FingerprintTrustPrompt (#510)", () => {
  afterEach(() => {
    act(() => useFingerprintTrustPromptStore.getState().clearPrompt(null));
    cleanup();
  });

  it("announces that a host key decision is needed when it opens", () => {
    render(
      <MemoryRouter>
        <FingerprintTrustPrompt />
      </MemoryRouter>
    );
    expect(screen.queryByRole("alert")).toBeNull();

    act(() => {
      void useFingerprintTrustPromptStore.getState().openPrompt({
        hostId: "h1",
        hostLabel: "Prod",
        hostname: "prod.example.com",
        port: 22,
        candidates: [],
      });
    });

    expect(screen.getByRole("alert").textContent).toBe("Host key approval needed for Prod.");
  });

  it("focuses Reject and only accepts a deliberately chosen key", async () => {
    render(<MemoryRouter><FingerprintTrustPrompt /></MemoryRouter>);
    const first: KnownHostScanResult = {
      algorithm: "ssh-ed25519",
      fingerprint: "SHA256:first",
      hostname: "fixture.invalid",
      port: 22,
      publicKey: "fixture-key-1",
    };
    const second: KnownHostScanResult = {
      ...first,
      algorithm: "ssh-rsa",
      fingerprint: "SHA256:second",
      publicKey: "fixture-key-2",
    };
    let result: Promise<KnownHostScanResult | null> | undefined;
    act(() => {
      result = useFingerprintTrustPromptStore.getState().openPrompt({
        hostId: "fixture",
        hostLabel: "Fixture",
        hostname: "fixture.invalid",
        port: 22,
        candidates: [first, second],
      });
    });

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Reject" }));
    fireEvent.click(screen.getByRole("radio", { name: /ssh-rsa/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Trust this key" }));
    await expect(result).resolves.toEqual(second);
  });
});
