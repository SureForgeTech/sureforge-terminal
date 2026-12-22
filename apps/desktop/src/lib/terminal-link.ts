import { invokeTauriCommand, isTauriRuntime } from "./backend-runtime";

export interface TerminalLink {
  /** The normalized address: shown to the person, and exactly what opens. */
  address: string;
  host: string;
}

/**
 * A link in terminal output comes from whatever is running there, often on
 * another machine. Only web addresses are accepted. `URL` writes look-alike
 * host names in punycode and escapes control characters in the path, so the
 * address on screen is the one that opens.
 */
export function parseTerminalLink(text: string): TerminalLink | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  return { address: url.href, host: url.host };
}

export async function openTerminalLink(link: TerminalLink) {
  if (isTauriRuntime()) {
    // The packaged webview ignores window.open for an outside address.
    await invokeTauriCommand("terminal_workspace_open_web_link", {
      request: { address: link.address },
    });
    return;
  }
  window.open(link.address, "_blank", "noopener,noreferrer");
}
