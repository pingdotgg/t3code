import type { KinAppRequirement } from "@t3tools/contracts";
import type { AsyncResult } from "effect/reactivity";

import { kinHostLacksCall } from "./kinHost.ts";

/** Whether this app may open its Kin host, from the host's `kin.app.requirement`. */
export type KinAppGate =
  | { readonly _tag: "ok" }
  /** The host predates the requirement, so it asks for no minimum. */
  | { readonly _tag: "hostOlder" }
  | {
      readonly _tag: "updateNeeded";
      readonly link: string | null;
      readonly minimumLevel: number;
    }
  | { readonly _tag: "checking" };

export function kinAppGate(input: {
  readonly requirement: AsyncResult.AsyncResult<KinAppRequirement, unknown>;
  readonly ownLevel: number;
}): KinAppGate {
  const { requirement, ownLevel } = input;
  // A held answer being read again (after a reconnect, or from another host) may be stale.
  if (requirement._tag === "Initial" || requirement.waiting) return { _tag: "checking" };
  if (requirement._tag === "Failure")
    // Any other failure is no reason to hold the app; its own screens show what went wrong.
    return kinHostLacksCall(requirement.cause) ? { _tag: "hostOlder" } : { _tag: "ok" };
  const { minimumLevel, link } = requirement.value;
  return minimumLevel !== null && ownLevel < minimumLevel
    ? { _tag: "updateNeeded", link, minimumLevel }
    : { _tag: "ok" };
}
