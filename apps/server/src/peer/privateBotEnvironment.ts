import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TeamRelayError, TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";

const WHOAMI_TIMEOUT = "2 seconds";
const NO_COPY_OR_FALLBACK =
  "Never copy credentials from here and do not fall back to a local or shared machine.";

interface PrivateBotOwnershipDeps {
  readonly policy: Option.Option<ManagedPolicy.ManagedPolicy["Service"]>;
  readonly relay: Option.Option<TeamRelay.TeamRelay["Service"]>;
}

/**
 * Captures optional ManagedPolicy and TeamRelay services at construction time so background
 * fibers (remote followers, handoff recovery) still enforce private-machine ownership when no
 * MCP request scope is active. Call-time services still override these for scoped tests.
 */
export const capturePrivateBotOwnershipDeps: Effect.Effect<PrivateBotOwnershipDeps> = Effect.all({
  policy: Effect.serviceOption(ManagedPolicy.ManagedPolicy),
  relay: Effect.serviceOption(TeamRelay.TeamRelay),
});

const resolvePolicy = (deps?: PrivateBotOwnershipDeps) =>
  Effect.serviceOption(ManagedPolicy.ManagedPolicy).pipe(
    Effect.map((current) => Option.orElse(current, () => deps?.policy ?? Option.none())),
  );

const resolveRelay = (deps?: PrivateBotOwnershipDeps) =>
  Effect.serviceOption(TeamRelay.TeamRelay).pipe(
    Effect.map((current) => Option.orElse(current, () => deps?.relay ?? Option.none())),
  );

// Access level and machine labels cannot establish ownership. A provisioner pins
// one private environment in managed policy. Sign-out and account switches invalidate it.
export const privateBotBindingWith = (deps?: PrivateBotOwnershipDeps) =>
  resolvePolicy(deps).pipe(
    Effect.map((policy) => Option.getOrUndefined(policy)?.document?.privateBotEnvironment),
  );

type PrivateBotOwnershipStatus =
  | { readonly state: "unconfigured" }
  | { readonly state: "verified"; readonly environmentId: EnvironmentId }
  | { readonly state: "owner_mismatch"; readonly environmentId: EnvironmentId }
  | { readonly state: "signed_out"; readonly environmentId: EnvironmentId }
  | {
      readonly state: "unverified";
      readonly environmentId: EnvironmentId;
      readonly reason: "relay_unavailable" | "whoami_failed";
    };

const isTeamRelayError = Schema.is(TeamRelayError);

const classifyWhoamiError = (
  environmentId: EnvironmentId,
  error: unknown,
): Extract<PrivateBotOwnershipStatus, { readonly state: "signed_out" | "unverified" }> => {
  if (
    isTeamRelayError(error) &&
    (error.reason === "disabled" ||
      error.reason === "not-configured" ||
      (error.reason === "refused" && (error.status === 401 || error.status === 403)))
  ) {
    return { state: "signed_out", environmentId };
  }
  return { state: "unverified", environmentId, reason: "whoami_failed" };
};

const verifyPrivateEnvironment = Effect.fn("privateBotEnvironment.verify")(function* (
  target: EnvironmentId,
  deps?: PrivateBotOwnershipDeps,
): Effect.fn.Return<PrivateBotOwnershipStatus> {
  const binding = yield* privateBotBindingWith(deps);
  if (binding?.environmentId !== target) return { state: "unconfigured" };
  const relay = yield* resolveRelay(deps);
  if (Option.isNone(relay)) {
    return {
      state: "unverified",
      environmentId: binding.environmentId,
      reason: "relay_unavailable",
    };
  }
  const checked = yield* relay.value.call("teamrelay.whoami", []).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TeamRelayIdentity)),
    Effect.timeout(WHOAMI_TIMEOUT),
    Effect.map((identity): PrivateBotOwnershipStatus =>
      identity.personId === binding.ownerPersonId
        ? { state: "verified", environmentId: binding.environmentId }
        : { state: "owner_mismatch", environmentId: binding.environmentId },
    ),
    Effect.catch((error) => Effect.succeed(classifyWhoamiError(binding.environmentId, error))),
  );
  return checked;
});

interface PrivateOwnershipDenial {
  /** True when sign-in is definitely absent or belongs to another account, not a brief relay drop. */
  readonly definitive: boolean;
  readonly code: "capability_denied" | "orchestration_error";
  readonly message: string;
}

/**
 * Checks whether `environmentId` is pinned as a private bot machine and, if so, verifies the
 * current TruSphere sign-in matches the assigned owner. Returns `undefined` when access is allowed.
 * Never includes `ownerPersonId`, email, or credentials in the returned message.
 */
export const checkPrivateEnvironmentAccess = Effect.fn("privateBotEnvironment.checkAccess")(
  function* (
    environmentId: EnvironmentId,
    deps?: PrivateBotOwnershipDeps,
  ): Effect.fn.Return<PrivateOwnershipDenial | undefined> {
    const status = yield* verifyPrivateEnvironment(environmentId, deps);
    if (status.state === "unconfigured") {
      return undefined;
    }
    if (status.state === "verified") return undefined;
    switch (status.state) {
      case "owner_mismatch":
        return {
          definitive: true,
          code: "capability_denied",
          message: `Unable to verify the owner of this private machine: The Hub is signed in to a different TruSphere account. Sign in with the assigned owner account in The Hub and try again. ${NO_COPY_OR_FALLBACK}`,
        };
      case "signed_out":
        return {
          definitive: true,
          code: "capability_denied",
          message: `Unable to verify the owner of this private machine: TruSphere sign-in is missing or revoked. Sign in to TruSphere in The Hub and try again. ${NO_COPY_OR_FALLBACK}`,
        };
      case "unverified":
        return {
          definitive: status.reason === "relay_unavailable",
          code: status.reason === "relay_unavailable" ? "capability_denied" : "orchestration_error",
          message: `Unable to verify the owner of this private machine. Check your TruSphere sign-in and connection in The Hub and try again. ${NO_COPY_OR_FALLBACK}`,
        };
    }
  },
);

export const assertPrivateEnvironmentOwner = Effect.fn("privateBotEnvironment.assertOwner")(
  function* (environmentId: EnvironmentId, deps?: PrivateBotOwnershipDeps) {
    const denial = yield* checkPrivateEnvironmentAccess(environmentId, deps);
    if (denial === undefined) return;
    return yield* new OrchestratorMcpFailure({
      code: denial.code,
      message: denial.message,
    });
  },
);
