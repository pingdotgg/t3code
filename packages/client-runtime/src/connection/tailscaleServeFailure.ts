import type { TailscaleServeFailure } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/**
 * Actionable client copy for a host-reported Tailscale Serve setup failure.
 */
export function tailscaleServeFailureMessage(
  failure: TailscaleServeFailure | undefined,
  hostOs?: string,
  resolve: M = mFallback,
): string | null {
  if (failure === undefined) return null;
  switch (failure.reason) {
    case "permission-denied":
      return hostOs === "linux"
        ? resolve(
            msg(
              "Tailscale Serve failed: permission denied. Run `sudo tailscale set --operator=$USER` once on this machine.",
            ),
          )
        : resolve(
            msg(
              "Tailscale Serve failed: permission denied. Check Tailscale permissions on this machine.",
            ),
          );
    case "https-disabled":
      return resolve(
        msg(
          "Tailscale Serve failed: HTTPS certificates are disabled on your tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns.",
        ),
      );
    case "port-occupied":
      return failure.servePort !== undefined
        ? resolve(
            msg`Tailscale Serve failed: HTTPS port ${{ port: String(failure.servePort) }} already serves another server or app.`,
          )
        : resolve(
            msg("Tailscale Serve failed: its HTTPS port already serves another server or app."),
          );
    case "unsupported-target":
      return resolve(
        msg(
          "Tailscale Serve failed: this Tailscale install can only proxy to localhost. Bind --host 127.0.0.1 or 0.0.0.0 instead.",
        ),
      );
    case "not-running":
      return resolve(
        msg(
          "Tailscale Serve failed: Tailscale is not running on this machine. Start Tailscale and wait for it to connect.",
        ),
      );
    case "not-logged-in":
      return resolve(
        msg(
          "Tailscale Serve failed: Tailscale is not signed in. Run `tailscale up` on this machine.",
        ),
      );
    case "unknown":
      return resolve(
        msg(
          "Tailscale Serve failed. Check that Tailscale is running with MagicDNS and HTTPS certificates enabled.",
        ),
      );
  }
}
