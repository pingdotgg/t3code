import { ConnectionBlockedError } from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";

export function assertBrowserTunnelAvailable(serviceWorkerAvailable: boolean) {
  if (!serviceWorkerAvailable)
    throw new ConnectionBlockedError({
      reason: "unsupported",
      hop: "device",
      ...translatableDetail(
        msg(
          "Encrypted environment connections require Service Worker support. Open the web app over HTTPS or localhost, or use the Cove desktop or mobile app.",
        ),
      ),
    });
}
