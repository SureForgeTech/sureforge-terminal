import type { ITerminalAddon, Terminal } from "@xterm/xterm";

interface GpuAddon extends ITerminalAddon {
  onContextLoss: (listener: () => void) => { dispose: () => void };
}

export type GpuAddonLoader = () => Promise<new () => GpuAddon>;

/** The terminal's graphics renderer, switched on only while the pane is on screen. */
export interface TerminalGpuRenderer {
  setWanted: (wanted: boolean) => void;
  dispose: () => void;
}

interface TerminalGpuRendererOptions {
  load?: GpuAddonLoader;
  /** The two renderers measure a character differently, so the terminal has to be fitted again. */
  onRendererChange?: () => void;
}

/** Losing the graphics context this often means it will not hold here. */
const MAX_CONTEXT_LOSSES = 3;

let addonConstructor: (new () => GpuAddon) | undefined;

const loadWebglAddon: GpuAddonLoader = async () => {
  addonConstructor ??= (await import("@xterm/addon-webgl")).WebglAddon;
  return addonConstructor;
};

/** Fetches the renderer early, so the first terminal does not start with the page renderer. */
export function preloadTerminalGpuRenderer() {
  loadWebglAddon().catch(() => {
    // The first terminal tries again, and reports it.
  });
}

/**
 * The addon starts its cursor timer before it asks for WebGL2 and never stops
 * it when there is none, so ask first.
 */
function hasWebgl2() {
  const context = document.createElement("canvas").getContext("webgl2");
  context?.getExtension("WEBGL_lose_context")?.loseContext();
  return Boolean(context);
}

/**
 * Draws a terminal with the graphics chip instead of one page element per run
 * of text.
 *
 * xterm keeps its page renderer whenever this one is absent, so every failure
 * here (no WebGL2, a context the system took back) leaves a working terminal.
 * A pane that is hidden gives its context up: the web view allows only a
 * limited number and silently takes the oldest one away when it runs out.
 */
export function createTerminalGpuRenderer(
  terminal: Pick<Terminal, "element" | "loadAddon" | "options">,
  { load = loadWebglAddon, onRendererChange }: TerminalGpuRendererOptions = {}
): TerminalGpuRenderer {
  let addon: GpuAddon | undefined;
  let wanted = false;
  let disposed = false;
  let unavailable = false;
  let losses = 0;
  let supported: boolean | undefined;

  const canvasesInUse = () =>
    Array.from(terminal.element?.querySelectorAll<HTMLCanvasElement>(".xterm-screen > canvas") ?? []);

  const stop = () => {
    if (!addon) return;
    const canvases = canvasesInUse();
    const current = addon;
    addon = undefined;
    // The addon leaves its cursor timer running for good unless blinking is off
    // when it goes, and that timer keeps the whole terminal in memory.
    const { cursorBlink } = terminal.options;
    terminal.options.cursorBlink = false;
    // Puts the page renderer back.
    current.dispose();
    terminal.options.cursorBlink = cursorBlink;
    // A dropped canvas holds its context until it is collected; hand it back now.
    for (const canvas of canvases) {
      canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
    }
  };

  const start = (Addon: new () => GpuAddon) => {
    if (addon || disposed || !wanted || unavailable) return;
    supported ??= hasWebgl2();
    if (!supported) {
      unavailable = true;
      console.warn("[terminal] drawing without the graphics chip: WebGL2 is not available");
      return;
    }
    let next: GpuAddon | undefined;
    try {
      next = new Addon();
      terminal.loadAddon(next);
    } catch (error) {
      unavailable = true;
      next?.dispose();
      // A renderer that failed half way leaves its empty link layer behind.
      for (const canvas of canvasesInUse()) canvas.remove();
      console.warn("[terminal] drawing without the graphics chip:", error);
      return;
    }
    addon = next;
    next.onContextLoss(() => {
      if (addon !== next) return;
      losses += 1;
      unavailable = losses >= MAX_CONTEXT_LOSSES;
      stop();
      onRendererChange?.();
    });
    onRendererChange?.();
  };

  return {
    setWanted(next) {
      wanted = next;
      if (!next) {
        stop();
        return;
      }
      if (addon || disposed || unavailable) return;
      if (load === loadWebglAddon && addonConstructor) {
        start(addonConstructor);
        return;
      }
      load().then(start, (error: unknown) => {
        unavailable = true;
        console.warn("[terminal] drawing without the graphics chip:", error);
      });
    },
    dispose() {
      disposed = true;
      stop();
    },
  };
}
