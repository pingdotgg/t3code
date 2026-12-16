import { connectAvailability } from "./connectAvailability.ts";

/**
 * `~/.t3` may be shared with a T3 Code install that saved relay secrets. The secret store hides
 * them, so nothing finds a relay URL, a link or a tunnel to revive, and it never deletes them.
 */
export const isDormantConnectSecret = (name: string): boolean =>
  !connectAvailability.available && name.startsWith("cloud-");
