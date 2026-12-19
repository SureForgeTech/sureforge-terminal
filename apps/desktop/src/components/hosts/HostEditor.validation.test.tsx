// @vitest-environment happy-dom
// Cover required fields and protocol-specific validation after submission.
//
// Named HostEditor.validation.test so it does not collide with the sibling
// HostEditor.test.ts (TypeScript deduplicates same-basename inputs differing
// only by extension).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostEditor } from "./HostEditor";

afterEach(cleanup);

function renderEditor(onSave = vi.fn()) {
  render(<HostEditor open onClose={() => {}} onSave={onSave} />);
  return onSave;
}

function inputFor(labelText: string): HTMLInputElement {
  return screen.getByRole("textbox", { name: labelText }) as HTMLInputElement;
}

function submitEditor() {
  const form = inputFor("Label").form;
  if (!form) throw new Error("host editor form not found");
  fireEvent.submit(form);
}

describe("HostEditor form validation", () => {
  it("marks required fields on a fresh form and names errors after submit", () => {
    renderEditor();

    expect(screen.queryByRole("alert")).toBeNull();
    for (const name of ["Label", "Hostname", "Username", "Port"]) {
      expect(inputFor(name).getAttribute("aria-required")).toBe("true");
    }
    submitEditor();
    expect(screen.getByText("A label is required.")).toBeTruthy();
    expect(screen.getByText("A hostname is required.")).toBeTruthy();
    expect(screen.getByText("A username is required.")).toBeTruthy();
    expect(screen.getByText("3 fields still need attention.")).toBeTruthy();
  });

  it("marks an invalid field for assistive tech", () => {
    renderEditor();

    submitEditor();
    expect(inputFor("Label").getAttribute("aria-invalid")).toBe("true");
    expect(inputFor("Hostname").getAttribute("aria-invalid")).toBe("true");
    expect(inputFor("Username").getAttribute("aria-invalid")).toBe("true");
  });

  it("points each field's description at that field's own message", () => {
    renderEditor();

    submitEditor();
    const fields = [
      ["Label", "A label is required."],
      ["Hostname", "A hostname is required."],
      ["Username", "A username is required."],
    ] as const;

    for (const [labelText, message] of fields) {
      const describedBy = inputFor(labelText).getAttribute("aria-describedby");
      expect(describedBy, `${labelText} must describe itself`).toBeTruthy();

      const target = document.getElementById(describedBy as string);
      expect(target, `${labelText} description target must exist`).not.toBeNull();
      expect(target?.textContent, `${labelText} description target`).toBe(message);
    }
  });

  it("focuses the first invalid field and saves when required fields are filled", () => {
    const onSave = renderEditor();
    submitEditor();
    expect(document.activeElement).toBe(inputFor("Label"));
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "gateway.internal" } });
    fireEvent.change(inputFor("Username"), { target: { value: "operator" } });
    submitEditor();

    expect(onSave).toHaveBeenCalledOnce();
  });

  it("clears a field's error once it is filled in", () => {
    renderEditor();
    submitEditor();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });

    expect(screen.queryByText("A label is required.")).toBeNull();
    expect(inputFor("Label").getAttribute("aria-invalid")).toBeNull();
    expect(screen.getByText("2 fields still need attention.")).toBeTruthy();
  });

  it("rejects a port that is not a number", () => {
    renderEditor();

    fireEvent.change(inputFor("Port"), { target: { value: "not-a-port" } });

    submitEditor();
    expect(screen.getByText("Enter a number.")).toBeTruthy();
    expect(inputFor("Port").getAttribute("aria-invalid")).toBe("true");
  });

  it("rejects a port outside the valid range", () => {
    renderEditor();

    fireEvent.change(inputFor("Port"), { target: { value: "70000" } });

    submitEditor();
    expect(screen.getByText("Enter a port between 1 and 65535.")).toBeTruthy();
  });

  it.each(["70000", "not-a-port", ""])("rejects port %j at submit", (port) => {
    const onSave = renderEditor();
    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "gateway.internal" } });
    fireEvent.change(inputFor("Username"), { target: { value: "operator" } });
    fireEvent.change(inputFor("Port"), { target: { value: port } });
    submitEditor();

    expect(document.activeElement).toBe(inputFor("Port"));
    expect(inputFor("Port").getAttribute("aria-invalid")).toBe("true");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("announces a field error as an alert", () => {
    // The aria-describedby linkage carries the message to a screen-reader
    // user who navigates to the field. The alert role is what announces it
    // when the error appears while focus is elsewhere.
    renderEditor();

    submitEditor();
    expect(screen.getByText("A label is required.").getAttribute("role")).toBe("alert");
    expect(screen.getByText("A hostname is required.").getAttribute("role")).toBe("alert");
    expect(screen.getByText("A username is required.").getAttribute("role")).toBe("alert");

    fireEvent.change(inputFor("Port"), { target: { value: "not-a-port" } });
    expect(screen.getByText("Enter a number.").getAttribute("role")).toBe("alert");
  });

  it("accepts a serial baud rate that is above the TCP port range", () => {
    renderEditor();

    const protocol = screen.getByText("Protocol").closest("label")?.querySelector("select");
    if (!protocol) {
      throw new Error("protocol select not found");
    }
    fireEvent.change(protocol, { target: { value: "serial" } });

    // Serial uses the port field as a baud rate; 115200 is its default and
    // must not be rejected by the 1-65535 TCP port range.
    submitEditor();
    expect(inputFor("Baud rate").getAttribute("value")).toBe("115200");
    expect(screen.queryByText("Enter a port between 1 and 65535.")).toBeNull();
    expect(screen.getByText("A device path is required.")).toBeTruthy();
  });

  it("does not ask for a hostname or username on a local shell", () => {
    renderEditor();

    const protocol = screen.getByText("Protocol").closest("label")?.querySelector("select");
    if (!protocol) {
      throw new Error("protocol select not found");
    }
    fireEvent.change(protocol, { target: { value: "localShell" } });

    submitEditor();
    expect(screen.queryByText("A hostname is required.")).toBeNull();
    expect(screen.queryByText("A username is required.")).toBeNull();
    expect(screen.getByText("A label is required.")).toBeTruthy();
  });
});
