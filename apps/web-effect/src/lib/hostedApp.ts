import * as Schema from "effect/Schema";

export const HostedAppChannel = Schema.Literals(["latest", "nightly"]);
export type HostedAppChannel = typeof HostedAppChannel.Type;

/** apps/web's HOSTED_APP_CHANNEL: the release channel a hosted build was made for, if any. */
export function hostedAppChannel(): HostedAppChannel | null {
  const configured: string | undefined = import.meta.env.VITE_HOSTED_APP_CHANNEL;
  const channel = configured?.trim().toLowerCase();
  return channel === "latest" || channel === "nightly" ? channel : null;
}
