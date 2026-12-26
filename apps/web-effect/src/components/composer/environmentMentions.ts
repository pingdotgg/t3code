import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import * as Environments from "../../services/Environments.ts";
import * as LinkedEnvironments from "../../services/LinkedEnvironments.ts";

/**
 * apps/web's useComposerMenuItems machine inputs: the client's machines with their kind, the
 * machines the composer's environment links to, and whether it offers links at all.
 */
export const MentionableEnvironments = Schema.Struct({
  offered: Schema.Boolean,
  environments: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: Schema.String,
      machine: EnvironmentMachineKind,
    }),
  ),
  linked: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
});
export type MentionableEnvironments = typeof MentionableEnvironments.Type;

const NONE: MentionableEnvironments = { offered: false, environments: [], linked: [] };

export class LiveMentionableEnvironments extends Query.StreamService<LiveMentionableEnvironments>()(
  "composer/LiveMentionableEnvironments",
  { args: { environmentId: EnvironmentId }, success: MentionableEnvironments },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Effect.serviceOption(Environments.Environments);
      const servers = yield* Effect.serviceOption(EnvironmentServers.EnvironmentServers);
      const links = yield* Effect.serviceOption(LinkedEnvironments.LinkedEnvironments);
      const configOf = (environmentId: EnvironmentId) =>
        Option.isNone(servers)
          ? Effect.succeed(null)
          : Effect.map(Stream.runHead(servers.value.config(environmentId)), Option.getOrNull);
      return ({ environmentId }) =>
        Option.isNone(environments)
          ? Stream.succeed(NONE)
          : environments.value.entries.pipe(
              Stream.mapEffect(
                Effect.fn("LiveMentionableEnvironments.read")(function* (entries) {
                  const offered = offersLinkedEnvironments(yield* configOf(environmentId));
                  const names =
                    offered && Option.isSome(links)
                      ? yield* links.value.names(environmentId)
                      : new Map<EnvironmentId, string>();
                  const mentionable = yield* Effect.forEach(entries, (entry) =>
                    Effect.map(configOf(entry.environmentId), (config) => ({
                      environmentId: entry.environmentId,
                      label: entry.label,
                      machine: resolveEnvironmentMachineKind(config),
                    })),
                  );
                  return {
                    offered,
                    environments: mentionable,
                    linked: Array.from(names, ([id, label]) => ({ environmentId: id, label })),
                  };
                }),
              ),
            );
    }),
  );
}
