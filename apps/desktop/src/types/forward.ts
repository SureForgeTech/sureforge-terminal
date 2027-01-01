export interface PortForwardRecord {
  id: string;
  direction: "local" | "remote";
  sessionId: string;
  localHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  createdAt: string;
  /**
   * True when a local forward is published beyond this machine, so the panel
   * can say so instead of showing a forward that quietly listens on the LAN.
   */
  exposedToNetwork: boolean;
}
