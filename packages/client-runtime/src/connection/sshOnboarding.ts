import { msg } from "gt-i18n";
import type { DesktopSshEnvironmentTarget, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { translatableDetail } from "../errors/translatable.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  type ConnectionRoute,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import { ConnectionBlockedError, SshConnectionTarget } from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes } from "./routes.ts";
import { sshTargetKey } from "./sshTarget.ts";

export interface SshConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly connectionId: string;
  readonly target: DesktopSshEnvironmentTarget;
}

const isSshProfile = Schema.is(SshConnectionProfile);

export function differentMachineError(label: string) {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg(
        "That address reaches {host}, a different machine. Add it as its own environment instead.",
        { host: label },
      ),
    ),
  });
}

function hasDuplicateSshRoute(
  routes: ReadonlyArray<ConnectionRoute>,
  connectionId: string,
  targetKey: string,
): boolean {
  return routes.some((candidate) => {
    if (
      candidate.target._tag !== "SshConnectionTarget" ||
      candidate.target.connectionId === connectionId
    ) {
      return false;
    }
    const profile = Option.getOrNull(candidate.profile);
    return isSshProfile(profile) && sshTargetKey(profile.target) === targetKey;
  });
}

export const updateSshConnection = Effect.fn(
  "clientRuntime.connection.onboarding.updateSshConnection",
)(function* (input: SshConnectionUpdateInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const gateway = yield* ClientCapabilities.SshEnvironmentGateway;
  const saved = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  const routes = saved === undefined ? [] : connectionRoutes(saved);
  const route = routes.find(
    (candidate) =>
      candidate.target._tag === "SshConnectionTarget" &&
      candidate.target.connectionId === input.connectionId,
  );
  const existingProfile = route === undefined ? null : Option.getOrNull(route.profile);
  if (saved === undefined || route === undefined || !isSshProfile(existingProfile)) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("Only saved SSH routes can be edited.")),
    });
  }

  if (hasDuplicateSshRoute(routes, input.connectionId, sshTargetKey(input.target))) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("This environment already has an SSH route for that host.")),
    });
  }

  const provisioned = yield* gateway.provision(input.target, input.environmentId);
  if (provisioned.environmentId !== input.environmentId) {
    return yield* differentMachineError(provisioned.label);
  }

  const latest = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  const latestRoutes = latest === undefined ? [] : connectionRoutes(latest);
  if (
    hasDuplicateSshRoute(
      latestRoutes,
      input.connectionId,
      sshTargetKey(provisioned.bootstrap.target),
    )
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("This environment already has an SSH route for that host.")),
    });
  }

  const label = latest?.target.label ?? saved.target.label;
  const registration = new SshConnectionRegistration({
    target: new SshConnectionTarget({
      environmentId: input.environmentId,
      label,
      connectionId: input.connectionId,
    }),
    profile: new SshConnectionProfile({
      connectionId: input.connectionId,
      environmentId: input.environmentId,
      label,
      target: provisioned.bootstrap.target,
    }),
    credential: new BearerConnectionCredential({ token: provisioned.bearerToken }),
  });
  yield* registry.register(registration);
});
