import * as Command from "effect/ui/Command";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  const connected: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }> = Option.match(entries, {
    onNone: () => [],
    onSome: (list) => list.filter((entry) => !entry.primary && entry.phase === "connected"),
  });
  return connected.map(({ environmentId, label }) => ({
    environmentId,
    label,
    layer: services.value.get(environmentId),
  }));
});

const readOthers = Effect.flatMap(others, (targets) =>
  Effect.forEach(
    targets,
    ({ environmentId, label, layer }) =>
      Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) => api.sourceControlSettings).pipe(
        Effect.map((settings) => ({ environmentId, label, settings })),
        Effect.provide(layer),
        // An environment that can't answer drops out, as apps/web's offline targets do.
        Effect.option,
      ),
    { concurrency: "unbounded" },
  ),
).pipe(Effect.map((answers) => answers.flatMap((answer) => Option.toArray(answer))));

/** The other connected environments' ids, each time that set changes. */
export const connectedOtherIds: Stream.Stream<string> = Stream.unwrap(
  Effect.map(Effect.serviceOption(Environments.Environments), (environments) =>
    Option.isNone(environments)
      ? Stream.empty
      : environments.value.entries.pipe(
          Stream.map((list) =>
            list
              .filter((entry) => !entry.primary && entry.phase === "connected")
              .map((entry) => entry.environmentId)
              .join("\u0000"),
          ),
          Stream.changes,
        ),
  ),
);

/** Another connected environment's settings and the name it shows. */
export const OtherEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  settings: AgentsSourceControlSettings,
});
export type OtherEnvironment = typeof OtherEnvironment.Type;

/** Reads the other connected environments' Source control settings. */
export class ReadOtherEnvironments extends Command.Service<ReadOtherEnvironments>()(
  "settings/SourceControlSettings/ReadOtherEnvironments",
  { args: {}, success: Schema.Array(OtherEnvironment) },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => readOthers));
}

/** Writes a patch to every other connected environment but `skip`, then reads them back. */
export class SaveOtherEnvironments extends Command.Service<SaveOtherEnvironments>()(
  "settings/SourceControlSettings/SaveOtherEnvironments",
  {
    args: { patch: AgentsSourceControlPatch, skip: Schema.Array(EnvironmentId) },
    success: Schema.Array(OtherEnvironment),
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ patch, skip }) =>
      Effect.flatMap(others, (targets) =>
        Effect.forEach(
          targets.filter((target) => !skip.includes(target.environmentId)),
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
