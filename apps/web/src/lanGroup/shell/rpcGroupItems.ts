import type { LanGroupStreamItem } from "@t3tools/contracts";

/** What the desktop client passes on besides the server's items. */
export type RpcGroupSignal =
  | { readonly type: "item"; readonly item: LanGroupStreamItem }
  /** This app lost its own server; the stream resumes with a new snapshot on the next session. */
  | { readonly type: "session-lost" }
  | { readonly type: "failed" };

/**
 * Turns the RPC stream and this app's session into the items a group view reads. A group this
 * machine hosts has no link to report, so a snapshot alone means live; a lost session or a
 * failed stream is not live until the next snapshot.
 */
export function createGroupItemForwarder(
  onItem: (item: LanGroupStreamItem) => void,
): (signal: RpcGroupSignal) => void {
  let serverReportsLink = false;
  return (signal) => {
    if (signal.type !== "item") {
      serverReportsLink = false;
      onItem({
        type: "connection",
        state: signal.type === "failed" ? "offline" : "reconnecting",
      });
      return;
    }
    const item = signal.item;
    if (item.type === "connection") serverReportsLink = true;
    onItem(item);
    if (item.type === "snapshot" && !serverReportsLink) {
      onItem({ type: "connection", state: "connected" });
    }
  };
}
