// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTerminalGpuRenderer } from "./terminal-gpu-renderer";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup({ failsToStart = false } = {}) {
  const element = document.createElement("div");
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  element.append(screen);
  const addons: FakeAddon[] = [];

  class FakeAddon {
    lose: () => void = () => {};
    canvas = document.createElement("canvas");
    constructor() {
      addons.push(this);
    }
    activate() {
      screen.append(this.canvas);
      if (failsToStart) throw new Error("WebGL2 not supported");
    }
    blinkingWhenDisposed: boolean | undefined;
    dispose = vi.fn(() => {
      this.blinkingWhenDisposed = options.cursorBlink;
      if (!failsToStart) this.canvas.remove();
    });
    onContextLoss(listener: () => void) {
      this.lose = listener;
      return { dispose: () => {} };
    }
  }

  const options = { cursorBlink: true };
  const onRendererChange = vi.fn();
  const load = vi.fn(async () => FakeAddon);
  const renderer = createTerminalGpuRenderer(
    { element, options, loadAddon: (addon) => addon.activate(undefined as never) },
    { load, onRendererChange }
  );
  return { addons, load, onRendererChange, options, renderer, screen };
}

describe("createTerminalGpuRenderer", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      getExtension: () => null,
    } as unknown as RenderingContext);
  });

  it("starts when it is wanted and asks for a new fit", async () => {
    const { addons, onRendererChange, renderer, screen } = setup();
    renderer.setWanted(true);
    await settle();
    expect(addons).toHaveLength(1);
    expect(screen.querySelectorAll("canvas")).toHaveLength(1);
    expect(onRendererChange).toHaveBeenCalledOnce();
  });

  it("gives the canvas up while hidden and takes a new one when shown again", async () => {
    const { addons, renderer, screen } = setup();
    renderer.setWanted(true);
    await settle();
    renderer.setWanted(false);
    expect(addons[0]?.dispose).toHaveBeenCalledOnce();
    expect(screen.querySelectorAll("canvas")).toHaveLength(0);
    renderer.setWanted(true);
    await settle();
    expect(addons).toHaveLength(2);
  });

  it("stops the cursor before it lets go of the addon, which would leave its timer running", async () => {
    const { addons, options, renderer } = setup();
    renderer.setWanted(true);
    await settle();
    renderer.dispose();
    expect(addons[0]?.blinkingWhenDisposed).toBe(false);
    expect(options.cursorBlink).toBe(true);
  });

  it("does not start when the pane was hidden or closed while it was loading", async () => {
    const hidden = setup();
    hidden.renderer.setWanted(true);
    hidden.renderer.setWanted(false);
    const closed = setup();
    closed.renderer.setWanted(true);
    closed.renderer.dispose();
    await settle();
    expect(hidden.addons).toHaveLength(0);
    expect(closed.addons).toHaveLength(0);
  });

  it("never creates the addon without WebGL2, which would leave its timer running", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { addons, onRendererChange, renderer } = setup();
    renderer.setWanted(true);
    await settle();
    renderer.setWanted(false);
    renderer.setWanted(true);
    await settle();
    expect(addons).toHaveLength(0);
    expect(onRendererChange).not.toHaveBeenCalled();
  });

  it("keeps the page renderer for good when the addon cannot start", async () => {
    const { addons, onRendererChange, renderer, screen } = setup({ failsToStart: true });
    renderer.setWanted(true);
    await settle();
    expect(addons[0]?.dispose).toHaveBeenCalledOnce();
    expect(screen.querySelectorAll("canvas")).toHaveLength(0);
    expect(onRendererChange).not.toHaveBeenCalled();
    renderer.setWanted(false);
    renderer.setWanted(true);
    await settle();
    expect(addons).toHaveLength(1);
  });

  it("falls back when the context is lost, and stops trying after the third time", async () => {
    const { addons, onRendererChange, renderer } = setup();
    for (let round = 1; round <= 3; round += 1) {
      renderer.setWanted(true);
      await settle();
      expect(addons).toHaveLength(round);
      addons[round - 1]?.lose();
      expect(addons[round - 1]?.dispose).toHaveBeenCalledOnce();
      expect(onRendererChange).toHaveBeenCalledTimes(round * 2);
      renderer.setWanted(false);
    }
    renderer.setWanted(true);
    await settle();
    expect(addons).toHaveLength(3);
  });
});
