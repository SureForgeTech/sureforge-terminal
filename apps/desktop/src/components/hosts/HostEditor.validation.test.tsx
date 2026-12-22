// @vitest-environment happy-dom
//
// Form validation in the host editor.
//
// The submit button used to be disabled with no explanation anywhere. A user
// who left a required field blank saw a greyed-out "Create host" button and
// no indication of what was missing or which field was at fault. Each field
// now carries its own message, marked with aria-invalid, and the footer
// states how many fields still need attention.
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
  const label = screen.getByText(labelText).closest("label");
  const input = label?.querySelector("input");
  if (!input) {
    throw new Error(`no input found for ${labelText}`);
  }
  return input;
}

describe("HostEditor form validation", () => {
  it("marks required fields on a fresh form without showing errors", () => {
    renderEditor();

    // #689: the rules are known before typing (a required marker on each
    // field), but nothing is red until the person interacts or submits.
    expect(screen.getByPlaceholderText("Production Gateway").getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByText("A label is required.")).toBeNull();
    expect(screen.queryByText("A hostname is required.")).toBeNull();
    expect(screen.queryByText("A username is required.")).toBeNull();
    expect(screen.queryByText(/fields still need attention/)).toBeNull();
    expect(screen.getAllByText(/required/).length).toBeGreaterThanOrEqual(4);
  });

  it("names every missing required field after a submit attempt", () => {
    renderEditor();
    fireEvent.click(screen.getByRole("button", { name: "Create host" }));

    expect(screen.getByText("A label is required.")).toBeTruthy();
    expect(screen.getByText("A hostname is required.")).toBeTruthy();
    expect(screen.getByText("A username is required.")).toBeTruthy();
    expect(screen.getByText("3 fields still need attention.")).toBeTruthy();
  });

  it("marks an invalid field for assistive tech after interaction", () => {
    renderEditor();

    fireEvent.blur(inputFor("Label"));
    fireEvent.change(inputFor("Hostname"), { target: { value: "x" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "" } });
    fireEvent.blur(inputFor("Username"));

    expect(inputFor("Label").getAttribute("aria-invalid")).toBe("true");
    expect(inputFor("Hostname").getAttribute("aria-invalid")).toBe("true");
    expect(inputFor("Username").getAttribute("aria-invalid")).toBe("true");
    expect(inputFor("Port").getAttribute("aria-invalid")).toBeNull();
  });

  it("points each field's description at that field's own message", () => {
    renderEditor();

    const fields = [
      ["Label", "A label is required."],
      ["Hostname", "A hostname is required."],
      ["Username", "A username is required."],
    ] as const;

    for (const [labelText, message] of fields) {
      fireEvent.blur(inputFor(labelText));
      const describedBy = inputFor(labelText).getAttribute("aria-describedby");
      expect(describedBy, `${labelText} must describe itself`).toBeTruthy();

      const target = document.getElementById(describedBy as string);
      expect(target, `${labelText} description target must exist`).not.toBeNull();
      expect(target?.textContent, `${labelText} description target`).toBe(message);
    }
  });

  it("reveals every missing field when an invalid form is submitted", () => {
    // Submit stays available so an attempt can explain what is missing; the
    // handler still refuses to save.
    const onSave = renderEditor();

    const submit = screen.getByRole("button", { name: "Create host" });
    expect(submit.hasAttribute("disabled")).toBe(false);
    fireEvent.click(submit);

    expect(screen.getByText("A label is required.")).toBeTruthy();
    expect(screen.getByText("A hostname is required.")).toBeTruthy();
    expect(screen.getByText("A username is required.")).toBeTruthy();
    expect(screen.getByText("3 fields still need attention.")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("clears a field's error once it is filled in", () => {
    renderEditor();

    fireEvent.blur(inputFor("Label"));
    expect(screen.getByText("A label is required.")).toBeTruthy();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });

    expect(screen.queryByText("A label is required.")).toBeNull();
    expect(inputFor("Label").getAttribute("aria-invalid")).toBeNull();
  });

  it("rejects a port that is not a number", () => {
    renderEditor();

    fireEvent.change(inputFor("Port"), { target: { value: "not-a-port" } });

    expect(screen.getByText("Enter a number.")).toBeTruthy();
    expect(inputFor("Port").getAttribute("aria-invalid")).toBe("true");
  });

  it("rejects a port outside the valid range", () => {
    renderEditor();

    fireEvent.change(inputFor("Port"), { target: { value: "70000" } });

    expect(screen.getByText("Enter a port between 1 and 65535.")).toBeTruthy();
  });

  it("refuses to save a port that is out of range, even on submit", () => {
    // A range error that only renders is the same invisible failure as a
    // non-numeric one: the host would save with a red message showing and
    // then fail to connect.
    const onSave = renderEditor();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "gateway.internal" } });
    fireEvent.change(inputFor("Username"), { target: { value: "operator" } });

    const submit = screen.getByRole("button", { name: "Create host" });
    fireEvent.change(inputFor("Port"), { target: { value: "70000" } });
    fireEvent.click(submit);
    expect(screen.getByText("Enter a port between 1 and 65535.")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(inputFor("Port"), { target: { value: "65535" } });
    fireEvent.click(submit);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("refuses to save a port that is not a number, even on submit", () => {
    // The message alone is not enough: if the port error were not part of
    // what blocks the save, a typo'd port would surface later as an invisible
    // connect failure — the whole reason the field is validated here.
    const onSave = renderEditor();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "gateway.internal" } });
    fireEvent.change(inputFor("Username"), { target: { value: "operator" } });

    const submit = screen.getByRole("button", { name: "Create host" });
    fireEvent.change(inputFor("Port"), { target: { value: "not-a-port" } });
    fireEvent.click(submit);
    expect(screen.getByText("Enter a number.")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(inputFor("Port"), { target: { value: "22" } });
    fireEvent.click(submit);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("requires a real sign-in method when opened for quick connect", () => {
    const onSave = vi.fn();
    render(
      <HostEditor
        open
        initialValues={{
          label: "deploy@example.com",
          hostname: "example.com",
          username: "deploy",
          port: "22",
        }}
        requireCredentials
        onClose={() => {}}
        onSave={onSave}
      />
    );

    expect(screen.queryByText("Choose how to sign in: Password or Private key.")).toBeNull();
    const submit = screen.getByRole("button", { name: "Create host" });

    // An attempt explains the missing choice instead of doing nothing.
    fireEvent.click(submit);
    expect(screen.getByText("Choose how to sign in: Password or Private key.")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    const auth = screen.getByRole("combobox", { name: /^Auth method/ }) as HTMLSelectElement;
    fireEvent.change(auth, { target: { value: "privateKey" } });
    expect(screen.getByText("Add the private key path for this host.")).toBeTruthy();
    fireEvent.click(submit);
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText("~/.ssh/id_ed25519"), {
      target: { value: "~/.ssh/id_ed25519" },
    });
    expect(submit.hasAttribute("disabled")).toBe(false);
  });

  it("requires a port before the host can be saved", () => {
    const onSave = renderEditor();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "gateway.internal" } });
    fireEvent.change(inputFor("Username"), { target: { value: "operator" } });

    // The field starts at the protocol's default port, so it has to be
    // cleared to be empty.
    fireEvent.change(inputFor("Port"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Create host" }));

    expect(screen.getByText("A port is required.")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("does not save a host whose port is invalid", () => {
    // The disabled button is the first line of defence; the submit handler's
    // own guard is the second, and it is the one a keyboard or a scripted
    // submit reaches.
    const onSave = renderEditor();

    fireEvent.change(inputFor("Label"), { target: { value: "Production Gateway" } });
    fireEvent.change(inputFor("Hostname"), { target: { value: "gateway.internal" } });
    fireEvent.change(inputFor("Username"), { target: { value: "operator" } });
    fireEvent.change(inputFor("Port"), { target: { value: "not-a-port" } });

    const form = document.querySelector("form");
    if (!form) {
      throw new Error("host editor form not found");
    }
    fireEvent.submit(form);

    expect(onSave).not.toHaveBeenCalled();
  });

  it("announces a field error as an alert", () => {
    // The aria-describedby linkage carries the message to a screen-reader
    // user who navigates to the field. The alert role is what announces it
    // when the error appears while focus is elsewhere.
    renderEditor();

    fireEvent.blur(inputFor("Label"));
    fireEvent.blur(inputFor("Hostname"));
    fireEvent.blur(inputFor("Username"));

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
    expect(inputFor("Baud rate").getAttribute("value")).toBe("115200");
    fireEvent.blur(inputFor("Baud rate"));
    expect(screen.queryByText("Enter a port between 1 and 65535.")).toBeNull();
    fireEvent.blur(inputFor("Device path"));
    expect(screen.getByText("A device path is required.")).toBeTruthy();
  });

  it("does not ask for a hostname or username on a local shell", () => {
    renderEditor();

    const protocol = screen.getByText("Protocol").closest("label")?.querySelector("select");
    if (!protocol) {
      throw new Error("protocol select not found");
    }
    fireEvent.change(protocol, { target: { value: "localShell" } });

    expect(screen.queryByText("A hostname is required.")).toBeNull();
    expect(screen.queryByText("A username is required.")).toBeNull();

    // The remaining required field still explains itself once touched.
    fireEvent.blur(inputFor("Label"));
    expect(screen.getByText("A label is required.")).toBeTruthy();
  });
});
