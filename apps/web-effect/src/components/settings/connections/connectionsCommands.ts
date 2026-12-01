import { Command, Component } from "@effect/ui";
import { PullRequestRoutingPermission } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  EnvironmentMachineKind,
  resolveEnvironmentMachineKind,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Environments from "../../../services/Environments.ts";
import * as EnvironmentServices from "../../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { Confirm } from "../../../ui/index.ts";

/** A failure's message, or null on success; the settings page shows it in its banner. */
const Outcome = Schema.NullOr(Schema.String);
const outcome = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(error.message)),
  );

export class SetEnvironmentEnabled extends Command.Service<SetEnvironmentEnabled>()(
  "t3/SetEnvironmentEnabled",
  { args: { environmentId: EnvironmentId, enabled: Schema.Boolean }, success: Outcome },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, enabled }) =>
        outcome(environments.setEnabled(environmentId, enabled));
    }),
  );
}

/** apps/web's route removal: asks first, with the route and its address as the question. */
export class RemoveEnvironmentRoute extends Command.Service<RemoveEnvironmentRoute>()(
  "t3/RemoveEnvironmentRoute",
  {
    args: {
      environmentId: EnvironmentId,
      routeId: Schema.String,
      question: Schema.String,
      confirmLabel: Schema.String,
    },
    success: Outcome,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, routeId, question, confirmLabel }) =>
        Confirm.ask({ title: question, confirmLabel, destructive: true }).pipe(
          Effect.flatMap((confirmed) =>
            confirmed
              ? outcome(environments.removeRoute(environmentId, routeId))
              : Effect.succeed(null),
          ),
        );
    }),
  );
}

class ClipboardError extends Schema.TaggedError<ClipboardError>()("ClipboardError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not copy to the clipboard.";
  }
}

export class CopyConnectionText extends Command.Service<CopyConnectionText>()(
  "t3/CopyConnectionText",
  { args: { text: Schema.String }, success: Outcome },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }) =>
      outcome(
        Effect.tryPromise({
          try: () => navigator.clipboard.writeText(text),
          catch: (cause) => new ClipboardError({ cause }),
        }),
      ),
    ),
  );
}

export const SessionGrantsResult = Schema.Struct({
  authenticated: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  failed: Schema.Boolean,
});
export type SessionGrantsResult = typeof SessionGrantsResult.Type;

export class LoadSessionGrants extends Command.Service<LoadSessionGrants>()(
  "t3/LoadSessionGrants",
  { args: { environmentId: EnvironmentId }, success: SessionGrantsResult },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId }) =>
        environments.sessionGrants(environmentId).pipe(
          Effect.map((grants) => ({ ...grants, failed: false })),
          Effect.orElseSucceed(() => ({ authenticated: false, scopes: [], failed: true })),
        );
    }),
  );
}

/** apps/web's EnvironmentIconMenu: `null` returns the icon to the detected machine kind. */
export class SetEnvironmentIcon extends Command.Service<SetEnvironmentIcon>()(
  "t3/SetEnvironmentIcon",
  {
    args: { environmentId: EnvironmentId, icon: Schema.NullOr(EnvironmentMachineKind) },
    success: Outcome,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, icon }) =>
        environments.rpc(environmentId).client.pipe(
          Effect.flatMap((client) =>
            client[WS_METHODS.serverUpdateSettings]({ patch: { environmentIcon: icon } }),
          ),
          Effect.as<string | null>(null),
          Effect.catch((error) =>
            Effect.succeed(error instanceof Error ? error.message : String(error)),
          ),
        );
    }),
  );
}

export class SetPullRequestRouting extends Command.Service<SetPullRequestRouting>()(
  "t3/SetPullRequestRouting",
  {
    args: { environmentId: EnvironmentId, permission: PullRequestRoutingPermission },
    success: Outcome,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, permission }) =>
        outcome(environments.setPullRequestRouting(environmentId, permission));
    }),
  );
}

export class UpdateLoadBalancing extends Command.Service<UpdateLoadBalancing>()(
  "t3/UpdateLoadBalancing",
  {
    args: {
      enabled: Schema.optional(Schema.Boolean),
      weights: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
    },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ enabled, weights }) =>
        api
          .updateClientSettings({
            ...(enabled === undefined ? {} : { loadBalancingEnabled: enabled }),
            ...(weights === undefined ? {} : { loadBalancingWeights: weights }),
          })
          .pipe(Effect.as(Component.noop));
    }),
  );
}

export const COMMAND_LAYERS = [
  CopyConnectionText.layer,
  SetEnvironmentEnabled.layer,
  RemoveEnvironmentRoute.layer,
  LoadSessionGrants.layer,
  SetEnvironmentIcon.layer,
  SetPullRequestRouting.layer,
  UpdateLoadBalancing.layer,
] as const;

/** One saved machine's kind and version from its own server config; empty while unreachable. */
export const savedMachine = (environmentId: EnvironmentId) =>
  Stream.unwrap(
    Effect.map(Effect.service(ServerConfig.ServerConfig), (service) =>
      service.config.pipe(
        Stream.map((config) => ({
          environmentId,
          machine: resolveEnvironmentMachineKind(config),
          detected: config.environment.platform.machine ?? null,
          version: config.environment.serverVersion,
        })),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ).pipe(EnvironmentServices.streamInEnvironment(environmentId));

export const loadBalancingSettings = Stream.unwrap(
  Effect.map(Effect.service(SettingsCoreApi.SettingsCoreApi), (api) =>
    api.clientSettings.pipe(
      Stream.map((settings) => ({
        enabled: settings.loadBalancingEnabled,
        weights: settings.loadBalancingWeights,
      })),
    ),
  ),
);
