import type { TailscaleServeFailure } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** Why the environment's Tailscale Serve route is off and what turns it on. */
export function tailscaleServeFailureDescription(
  failure: TailscaleServeFailure,
  resolve: M = mFallback,
): string {
  switch (failure.reason) {
    case "permission-denied":
      return resolve(
        msg`Tailscale HTTPS is off: Tailscale does not let this user change Serve. On Linux, run ${{ command: "sudo tailscale set --operator=$USER" }} once.`,
      );
    case "https-disabled":
      return resolve(
        msg`Tailscale HTTPS is off: HTTPS certificates are off for this tailnet. Enable them at ${{ url: "https://login.tailscale.com/admin/dns" }}.`,
      );
    case "port-occupied":
      return resolve(
        msg`Tailscale HTTPS is off: port ${{ port: String(failure.servePort) }} already serves another server or app. Free that port or pick another one.`,
      );
    case "unsupported-target":
      return resolve(
        msg`Tailscale HTTPS is off: this Tailscale install can only proxy to localhost. Bind T3 Code to ${{ loopback: "127.0.0.1" }} or ${{ wildcard: "0.0.0.0" }} and restart it.`,
      );
    case "not-running":
      return resolve(msg("Tailscale HTTPS is off: Tailscale is not running. Start Tailscale."));
    case "not-logged-in":
      return resolve(
        msg`Tailscale HTTPS is off: Tailscale is signed out. Run ${{ command: "tailscale up" }}.`,
      );
    case "not-installed":
      return resolve(
        msg`Tailscale HTTPS is off: the ${{ command: "tailscale" }} command was not found. Install Tailscale.`,
      );
    case "unknown":
      return resolve(
        msg("Tailscale HTTPS is off: Tailscale could not set up the route. See the server log."),
      );
  }
}
