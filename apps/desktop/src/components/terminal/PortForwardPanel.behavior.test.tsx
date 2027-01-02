// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PortForwardPanel } from "./PortForwardPanel";
import { deleteLocalForward, listLocalForwards } from "../../lib/api";

vi.mock("../../lib/api", () => ({
  createLocalForward: vi.fn(), deleteLocalForward: vi.fn(), listLocalForwards: vi.fn(),
}));
afterEach(cleanup);

it("marks a forward that is published beyond this machine", async () => {
  // A forward bound to a host that is not this machine reaches everyone who
  // can route to it, so the panel says so where the user is looking.
  vi.mocked(listLocalForwards).mockResolvedValue({ forwards: [{
    id: "forward", direction: "local", sessionId: "session", localHost: "0.0.0.0",
    localPort: 15432, remoteHost: "127.0.0.1", remotePort: 5432, createdAt: "",
    exposedToNetwork: true,
  }] });
  render(<PortForwardPanel sessionId="session" />);
  expect(await screen.findByText("Exposed to the network")).toBeTruthy();
});

it("says that a wider bind host publishes the forward before it is created", async () => {
  vi.mocked(listLocalForwards).mockResolvedValue({ forwards: [] });
  render(<PortForwardPanel sessionId="session" />);
  fireEvent.change(screen.getByLabelText("Local bind host"), {
    target: { value: "0.0.0.0" },
  });
  expect(await screen.findByText(/will listen on 0\.0\.0\.0/)).toBeTruthy();
});

it("does not warn about a loopback bind host", async () => {
  vi.mocked(listLocalForwards).mockResolvedValue({ forwards: [] });
  render(<PortForwardPanel sessionId="session" />);
  expect(screen.queryByText(/will listen on/)).toBeNull();
});

it("shows a stop error and refreshes the removed forward", async () => {
  vi.mocked(listLocalForwards).mockResolvedValueOnce({ forwards: [{
    id: "forward", direction: "local", sessionId: "session", localHost: "localhost",
    localPort: 42000, remoteHost: "localhost", remotePort: 443, createdAt: "",
    exposedToNetwork: false,
  }] }).mockResolvedValue({ forwards: [] });
  vi.mocked(deleteLocalForward).mockRejectedValue(new Error("close failed"));
  const onChange = vi.fn();
  render(<PortForwardPanel sessionId="session" onChange={onChange} />);
  expect(await screen.findByText("localhost:42000")).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
  expect(await screen.findByText("close failed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(onChange).toHaveBeenCalledOnce();
});
