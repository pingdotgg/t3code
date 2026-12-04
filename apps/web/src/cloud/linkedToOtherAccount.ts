import type { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import * as Option from "effect/Option";

/**
 * Whether another T3 Connect account has linked the machine, so the signed-in
 * account can't link it until it unlinks (one account per machine). False
 * until the account's own list has landed and can say.
 */
export function linkedToOtherAccount(input: {
  readonly data: EnvironmentCloudLinkStateResult | null;
  readonly environmentId: string | null;
  readonly userId: string | null;
  readonly discovery: Pick<
    Discovery.RelayEnvironmentDiscoveryState,
    "account" | "machines" | "listed" | "refreshing" | "error"
  >;
}): boolean {
  const { data, discovery } = input;
  if (
    data?.accountLinked !== true ||
    input.userId === null ||
    input.environmentId === null ||
    discovery.account !== input.userId ||
    !discovery.listed ||
    discovery.refreshing ||
    Option.isSome(discovery.error)
  ) {
    return false;
  }
  return !discovery.machines.some((machine) => machine.environmentId === input.environmentId);
}
