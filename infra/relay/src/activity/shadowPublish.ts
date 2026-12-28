import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";

import { makeAggregateState } from "../agentActivity/agentActivityAggregate.ts";
import { isTerminalPhase } from "../agentActivity/agentActivityPayloads.ts";
import { chooseDelivery, type TargetRow } from "../agentActivity/deliveryDecisions.ts";
import type { DeviceCopy } from "./accountCopy.ts";
import * as ActivityAccountStore from "./ActivityAccountStore.ts";

const REGISTERED_FIELDS = [
  "platform",
  "app_version",
  "bundle_id",
  "aps_environment",
  "push_token",
  "preferences_json",
] as const;

type ObservedDevice = TargetRow &
  Pick<DeviceCopy, "device_id" | (typeof REGISTERED_FIELDS)[number]>;

/** A publish that Postgres already handled, with what it decided for this account. */
export interface PublishObservation {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly threadId: string;
  readonly state: RelayAgentActivityState | null;
  readonly proofJti: string;
  readonly nowMs: number;
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
  readonly targets: ReadonlyArray<{
    readonly device: ObservedDevice;
    readonly decision: string;
  }>;
}

export type PublishComparison =
  | { readonly status: "not_copied" }
  | { readonly status: "compared"; readonly differences: ReadonlyArray<string> };

/** What the relay would send, as text two stores can compare. */
export const describeDecision = (input: {
  readonly target: TargetRow;
  readonly platform: "ios" | "android";
  readonly aggregate: Parameters<typeof chooseDelivery>[0]["aggregate"];
  readonly state: RelayAgentActivityState | null;
  readonly nowMs: number;
}): string => {
  // Android decides when its queued job runs, from the same thread states.
  if (input.platform === "android") return "queued";
  const delivery = chooseDelivery(input);
  if (delivery === null) return "none";
  const { token: _token, ...rest } = delivery;
  return JSON.stringify(rest);
};

/** Applies a publish to this object's copy and lists where the copy disagrees with Postgres. */
export const observePublish = Effect.fn("shadowPublish.observePublish")(function* (
  observation: PublishObservation,
) {
  if ((yield* ActivityAccountStore.account).generation === 0) {
    return { status: "not_copied" } satisfies PublishComparison;
  }
  const { environmentId, environmentPublicKey, state, nowMs } = observation;
  const differences: Array<string> = [];
  const link = (yield* ActivityAccountStore.links).find(
    (candidate) => candidate.environmentId === environmentId,
  );
  if (link?.environmentPublicKey !== environmentPublicKey) {
    return { status: "compared", differences: ["link"] } satisfies PublishComparison;
  }
  if (
    link.notificationsEnabled !== observation.notificationsEnabled ||
    link.liveActivitiesEnabled !== observation.liveActivitiesEnabled
  ) {
    differences.push("link switches");
  }
  if ((yield* ActivityAccountStore.writeThread(observation)) === null) differences.push("proof");

  const devices = yield* ActivityAccountStore.devices;
  const liveDeviceIds = new Set(observation.targets.map(({ device }) => device.device_id));
  // Postgres prunes devices that lost their token without telling anyone, and nothing reaches them.
  if (devices.some((device) => device.push_token && !liveDeviceIds.has(device.device_id))) {
    differences.push("device extra");
  }
  const needsAggregate = observation.targets.some(
    ({ device }) => device.platform !== "android" && device.activity_push_token !== null,
  );
  const aggregate =
    link.liveActivitiesEnabled && needsAggregate
      ? makeAggregateState({
          activeStates: yield* ActivityAccountStore.cardStates,
          terminalState: state && isTerminalPhase(state) ? state : null,
          nowMs,
        })
      : null;
  for (const { device: live, decision } of observation.targets) {
    const device = devices.find((candidate) => candidate.device_id === live.device_id);
    if (device === undefined) {
      differences.push("device missing");
      continue;
    }
    for (const field of REGISTERED_FIELDS) {
      if (device[field] !== live[field]) differences.push(`device ${field}`);
    }
    const decided = describeDecision({
      // Only the sender knows what each card last showed, so that part comes from Postgres.
      target: {
        ...device,
        activity_push_token: live.activity_push_token,
        remote_started_at: live.remote_started_at,
        last_aggregate_json: live.last_aggregate_json,
        last_live_activity_delivery_at: live.last_live_activity_delivery_at,
      },
      platform: device.platform,
      aggregate,
      state: link.notificationsEnabled ? state : null,
      nowMs,
    });
    if (decided !== decision) differences.push("decision");
  }
  return {
    status: "compared",
    differences: [...new Set(differences)],
  } satisfies PublishComparison;
});
