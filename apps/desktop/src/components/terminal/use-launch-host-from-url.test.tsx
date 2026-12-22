// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchHostSession } from "../../lib/launch-host-session";
import { sampleHosts, type HostRecord } from "../../types/host";
import { useLaunchHostFromUrl } from "./use-launch-host-from-url";

vi.mock("../../lib/launch-host-session", () => ({
  launchHostSession: vi.fn(() => Promise.resolve({ ok: true, tabId: "tab-1" })),
}));

const launchMock = vi.mocked(launchHostSession);

function Harness({
  launchHost,
  tabs,
  selectTab,
}: {
  launchHost: HostRecord | undefined;
  tabs: Array<{ id: string; hostId?: string }>;
  selectTab: (tabId: string) => void;
}) {
  useLaunchHostFromUrl(launchHost, tabs, selectTab);
  return null;
}

describe("useLaunchHostFromUrl", () => {
  afterEach(cleanup);

  beforeEach(() => {
    launchMock.mockClear();
  });

  it("launches once for a host that has no session tab yet", () => {
    render(<Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />);

    expect(launchMock).toHaveBeenCalledTimes(1);
  });

  it("does not relaunch the host when the tab list changes (failed launch has no tab)", () => {
    // Regression for #747: the effect depended on `tabs`, so every tab change
    // re-ran it. A host whose launch failed has no tab, so each rerun started
    // the launch again and repeated the trust prompt or sign-in.
    const selectTab = vi.fn();
    const { rerender } = render(
      <Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={selectTab} />
    );

    // Another session's tab opens: the tab list changes identity but still has
    // no tab for this host.
    rerender(
      <Harness
        launchHost={sampleHosts[0]}
        tabs={[{ id: "tab-other", hostId: "unrelated-host" }]}
        selectTab={selectTab}
      />
    );
    rerender(
      <Harness
        launchHost={sampleHosts[0]}
        tabs={[
          { id: "tab-other", hostId: "unrelated-host" },
          { id: "tab-third", hostId: "another-host" },
        ]}
        selectTab={selectTab}
      />
    );

    expect(launchMock).toHaveBeenCalledTimes(1);
    expect(selectTab).not.toHaveBeenCalled();
  });

  it("selects an existing tab instead of launching", () => {
    const selectTab = vi.fn();

    render(
      <Harness
        launchHost={sampleHosts[0]}
        tabs={[{ id: "tab-existing", hostId: sampleHosts[0].id }]}
        selectTab={selectTab}
      />
    );

    expect(launchMock).not.toHaveBeenCalled();
    expect(selectTab).toHaveBeenCalledWith("tab-existing");
  });

  it("attempts a different host that arrives with no tab", () => {
    const { rerender } = render(
      <Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />
    );

    rerender(<Harness launchHost={sampleHosts[1]} tabs={[]} selectTab={vi.fn()} />);

    expect(launchMock).toHaveBeenCalledTimes(2);
    expect(launchMock).toHaveBeenNthCalledWith(2, sampleHosts[1]);
  });

  it("retries the same host after the selection goes away and comes back", () => {
    const { rerender } = render(
      <Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />
    );
    rerender(<Harness launchHost={undefined} tabs={[]} selectTab={vi.fn()} />);
    rerender(<Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />);

    // One attempt per navigation: leaving clears the guard, so a later
    // navigation to the same host is honored again.
    expect(launchMock).toHaveBeenCalledTimes(2);
    expect(launchMock).toHaveBeenNthCalledWith(2, sampleHosts[0]);
  });

  it("still warns when the launch fails after the tab list changes", async () => {
    // The failure warning must survive an unrelated dependency change: the
    // guard stops a relaunch, not the report of the attempt already running.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    launchMock.mockResolvedValueOnce({ ok: false, errorMessage: "boom" });
    const { rerender } = render(
      <Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />
    );

    rerender(
      <Harness
        launchHost={sampleHosts[0]}
        tabs={[{ id: "tab-other", hostId: "unrelated-host" }]}
        selectTab={vi.fn()}
      />
    );
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("[sessions] boom"));

    warn.mockRestore();
  });

  it("warns once when the same host is re-selected while its launch is in flight", async () => {
    // Clearing and re-selecting the host before the first launch settles
    // leaves two attempts observing the same shared result; one failure must
    // produce exactly one warning.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let settle: (result: { ok: boolean; errorMessage?: string }) => void = () => undefined;
    const shared = new Promise<Awaited<ReturnType<typeof launchHostSession>>>((resolve) => {
      settle = resolve;
    });
    launchMock.mockReturnValueOnce(shared);
    launchMock.mockReturnValueOnce(shared);

    const { rerender } = render(
      <Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />
    );
    rerender(<Harness launchHost={undefined} tabs={[]} selectTab={vi.fn()} />);
    rerender(<Harness launchHost={sampleHosts[0]} tabs={[]} selectTab={vi.fn()} />);
    expect(launchMock).toHaveBeenCalledTimes(2);

    settle({ ok: false, errorMessage: "boom" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("[sessions] boom");

    warn.mockRestore();
  });
});
