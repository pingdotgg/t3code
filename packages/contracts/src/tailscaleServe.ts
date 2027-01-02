import * as Schema from "effect/Schema";

/** What keeps Tailscale HTTPS off on a server that was asked to turn it on. */
export const TailscaleServeProblem = Schema.Literals([
  "not-running",
  "signed-out",
  "https-disabled",
  "operator-required",
  "port-in-use",
  "unknown",
]);
export type TailscaleServeProblem = typeof TailscaleServeProblem.Type;

/** Each says how to fix it. "unknown" has none, since Tailscale gave no reason T3 Code knows. */
export const TAILSCALE_SERVE_PROBLEM_COPY: Readonly<
  Record<Exclude<TailscaleServeProblem, "unknown">, string>
> = {
  "not-running": "T3 Code can't reach Tailscale. Check that it's installed and running.",
  "signed-out": "Sign in to Tailscale first.",
  "https-disabled":
    "HTTPS certificates are off for your tailnet. Turn them on at https://login.tailscale.com/admin/dns.",
  "operator-required":
    "Tailscale needs you to be its operator. Run `sudo tailscale set --operator=$USER` once.",
  "port-in-use":
    "Another server or app already uses this port on your tailnet. Choose a different port.",
};
