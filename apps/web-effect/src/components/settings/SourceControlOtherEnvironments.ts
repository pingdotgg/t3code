import { Command } from "effect/ui";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  AgentsSourceControlPatch,
  AgentsSourceControlSettings,
} from "../../domain/settings/AgentsSourceControlModel.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";

// apps/web's "All environments" scope on Source control & issues: the Repositories and writing
// rows read every connected environment (to show Mixed) and write to all of them. The page's own
// SettingsAgentsApi is the primary's; these reach the others through their environment services.

/** The other connected environments' settings, as each one reports them. */
const others = Effect.gen(function* () {
  const environments = yield* Effect.serviceOption(Environments.Environments);
  const services = yield* Effect.serviceOption(EnvironmentServices.EnvironmentServices);
  if (Option.isNone(environments) || Option.isNone(services)) return [];
  const entries = yield* environments.value.entries.pipe(Stream.runHead);
  const ids: ReadonlyArray<EnvironmentId> = Option.match(entries, {
    onNone: () => [],
    onSome: (list) =>
      list
        .filter((entry) => !entry.primary && entry.phase === "connected")
        .map((entry) => entry.environmentId),
  });
  return ids.map((environmentId) => ({ environmentId, layer: services.value.get(environmentId) }));
});

const readOthers = Effect.flatMap(others, (targets) =>
  Effect.forEach(
    targets,
    ({ layer }) =>
      Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) => api.sourceControlSettings).pipe(
        Effect.provide(layer),
        // An environment that can't answer drops out, as apps/web's offline targets do.
        Effect.option,
      ),
    { concurrency: "unbounded" },
  ),
).pipe(Effect.map((answers) => answers.flatMap((answer) => Option.toArray(answer))));

/** Reads the other connected environments' Source control settings. */
export class ReadOtherEnvironments extends Command.Service<ReadOtherEnvironments>()(
  "settings/SourceControlSettings/ReadOtherEnvironments",
  { args: {}, success: Schema.Array(AgentsSourceControlSettings) },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => readOthers));
}

/** Writes a patch to every other connected environment, then reads them back. */
export class SaveOtherEnvironments extends Command.Service<SaveOtherEnvironments>()(
  "settings/SourceControlSettings/SaveOtherEnvironments",
  {
    args: { patch: AgentsSourceControlPatch },
    success: Schema.Array(AgentsSourceControlSettings),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ patch }) =>
      Effect.flatMap(others, (targets) =>
        Effect.forEach(
          targets,
          ({ layer }) =>
            Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) =>
              api.saveSourceControlSettings(patch),
            ).pipe(Effect.provide(layer), Effect.ignore),
          { concurrency: "unbounded", discard: true },
        ),
      ).pipe(Effect.andThen(readOthers)),
    ),
  );
}
