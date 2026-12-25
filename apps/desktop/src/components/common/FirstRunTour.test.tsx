// @vitest-environment happy-dom
//
// Route-dismissal contract for the first-run tour. The tour is a
// bottom-right toast that overlapped the Sessions page's QUICK CONNECT
// rail, so it now dismisses on the first real route change — with one
// exception: the index route's "/" → "/hosts" startup redirect fires
// while the shell is still booting and must not kill the tour instantly.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Fragment, createElement, useState } from "react";
import {
  MemoryRouter,
  Navigate,
  Outlet,
  Route,
  Routes,
  useNavigate,
} from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../store/app-store";
import { FirstRunTour } from "./FirstRunTour";

const tourName = "First-run tour";

function Shell() {
  const navigate = useNavigate();
  return createElement(
    Fragment,
    null,
    createElement(Outlet),
    createElement(FirstRunTour),
    createElement(
      "button",
      { type: "button", onClick: () => navigate("/sessions") },
      "Go to sessions"
    )
  );
}

function renderTourApp(initialEntry: string, startPage = "/hosts") {
  return render(
    createElement(
      MemoryRouter,
      { initialEntries: [initialEntry] },
      createElement(
        Routes,
        null,
        createElement(
          Route,
          { path: "/", element: createElement(Shell) },
          createElement(Route, {
            index: true,
            element: createElement(Navigate, { to: startPage, replace: true }),
          }),
          createElement(Route, {
            path: "hosts",
            element: createElement("p", null, "Hosts page"),
          }),
          createElement(Route, {
            path: "sessions",
            element: createElement("p", null, "Sessions page"),
          })
        )
      )
    )
  );
}

beforeEach(() => {
  useAppStore.setState({ sawFirstRunTour: false });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ sawFirstRunTour: false });
});

describe("FirstRunTour route dismissal", () => {
  it("survives the startup redirect from / to /hosts", () => {
    renderTourApp("/");

    // The index route redirected while the shell stayed mounted; that is
    // boot, not navigation, so the tour must still be up.
    expect(useAppStore.getState().sawFirstRunTour).toBe(false);
    expect(screen.getByRole("status", { name: tourName })).toBeTruthy();
  });

  it("survives the startup redirect to the first terminal", () => {
    renderTourApp("/", "/sessions");
    expect(useAppStore.getState().sawFirstRunTour).toBe(false);
    expect(screen.getByRole("status", { name: tourName })).toBeTruthy();
  });

  it("stops watching the page once it is gone", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    useAppStore.setState({ sawFirstRunTour: true });
    render(createElement(MemoryRouter, null, createElement(FirstRunTour)));
    expect(observe).not.toHaveBeenCalled();
    observe.mockRestore();
  });

  it("dismisses on the first real navigation", () => {
    renderTourApp("/hosts");
    expect(screen.getByRole("status", { name: tourName })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Go to sessions" }));

    expect(useAppStore.getState().sawFirstRunTour).toBe(true);
    expect(screen.queryByRole("status", { name: tourName })).toBeNull();
  });

  it("stays dismissed when the shell remounts", () => {
    renderTourApp("/hosts");
    fireEvent.click(screen.getByRole("button", { name: "Go to sessions" }));
    expect(useAppStore.getState().sawFirstRunTour).toBe(true);

    // A remount (e.g. the shell re-rendering) must not resurrect it.
    renderTourApp("/hosts");
    expect(screen.queryByRole("status", { name: tourName })).toBeNull();
  });

  it("steps aside while a modal is open and comes back when it closes (#689)", async () => {
    function ModalHost() {
      const [open, setOpen] = useState(false);
      return createElement(
        Fragment,
        null,
        createElement(
          "button",
          { type: "button", onClick: () => setOpen((value) => !value) },
          open ? "Close modal" : "Open modal"
        ),
        open
          ? createElement(
              "div",
              { role: "dialog", "aria-modal": "true", "aria-label": "Fixture modal" },
              "Modal body"
            )
          : null
      );
    }

    render(
      createElement(
        MemoryRouter,
        { initialEntries: ["/hosts"] },
        createElement(
          Fragment,
          null,
          createElement(FirstRunTour),
          createElement(ModalHost)
        )
      )
    );
    expect(screen.getByRole("status", { name: tourName })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open modal" }));
    await waitFor(() =>
      expect(screen.queryByRole("status", { name: tourName })).toBeNull()
    );

    fireEvent.click(screen.getByRole("button", { name: "Close modal" }));
    await waitFor(() =>
      expect(screen.getByRole("status", { name: tourName })).toBeTruthy()
    );
  });
});
