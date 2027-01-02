import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import * as SettingsDataApi from "./SettingsDataApi.ts";

/** The primary environment's own SettingsDataApi, for a Settings scope of the primary alone. */
export class PrimarySettingsDataApi extends Context.Service<
  PrimarySettingsDataApi,
  SettingsDataApi.SettingsDataApi["Service"]
>()("@t3tools/web-effect/services/SettingsDataAcrossEnvironments/PrimarySettingsDataApi") {}

const make = Effect.gen(function* () {
  const primary = yield* SettingsDataApi.SettingsDataApi;
  const environments = yield* Environments.Environments;
  const services = yield* EnvironmentServices.EnvironmentServices;
  // The primary (or its stand-in), then the other environments connected now.
  const targets: Effect.Effect<readonly [EnvironmentId, ReadonlyArray<EnvironmentId>]> =
    Effect.zipWith(
      environments.rootId,
      Stream.runHead(environments.entries),
      (root, entries) =>
        [
          root,
          (entries._tag === "Some" ? entries.value : [])
            .filter(
              (env) => !env.primary && env.phase === "connected" && env.environmentId !== root,
            )
            .map((env) => env.environmentId),
        ] as const,
    );

  const on = <A, E>(
    environmentId: EnvironmentId,
    run: (api: SettingsDataApi.SettingsDataApi["Service"]) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    Effect.flatMap(environments.rootId, (primaryId) =>
      environmentId === primaryId
        ? run(primary)
        : Effect.provide(
            Effect.flatMap(Effect.service(SettingsDataApi.SettingsDataApi), run),
            services.get(environmentId),
          ),
    );
  /** Another environment that fails drops out; the primary's failure fails the read. */
  const everywhere = <A, E>(
    run: (api: SettingsDataApi.SettingsDataApi["Service"]) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(targets, ([primaryId, others]) =>
      Effect.forEach(
        [primaryId, ...others],
        (environmentId) => {
          const attempt = Effect.map(on(environmentId, run), (value) => ({
            environmentId,
            value,
          }));
          return environmentId === primaryId ? attempt : Effect.orElseSucceed(attempt, () => null);
        },
        { concurrency: "unbounded" },
      ),
    ).pipe(Effect.map((answers) => answers.filter((answer) => answer !== null)));

  const scheduledTasks: Stream.Stream<
    SettingsDataApi.DataScheduledTasks,
    Stream.Error<SettingsDataApi.SettingsDataApi["Service"]["scheduledTasks"]>
  > = Stream.unwrap(
    Effect.map(targets, ([primaryId, others]) => {
      const streams = [primaryId, ...others].map((environmentId) =>
        (environmentId === primaryId
          ? primary.scheduledTasks
          : Stream.unwrap(
              Effect.map(
                Effect.service(SettingsDataApi.SettingsDataApi),
                (api) => api.scheduledTasks,
              ),
            ).pipe(
              Stream.provide(services.get(environmentId)),
              Stream.catch(() => Stream.empty),
            )
        ).pipe(Stream.map((value) => ({ environmentId, value }))),
      );
      return Stream.mergeAll(streams, { concurrency: "unbounded" }).pipe(
        Stream.mapAccum(
          () => new Map<EnvironmentId, SettingsDataApi.DataScheduledTasks>(),
          (latest, { environmentId, value }) => {
            const next = new Map(latest).set(environmentId, value);
            const answers = [...next.values()];
            return [
              next,
              [
                {
                  tasks: answers.flatMap((answer) => answer.tasks),
                  timeZone: next.get(primaryId)?.timeZone ?? value.timeZone,
                  threadModeEnvironments: answers.flatMap(
                    (answer) => answer.threadModeEnvironments,
                  ),
                  sendModeEnvironments: answers.flatMap((answer) => answer.sendModeEnvironments),
                  serverOs: Object.assign({}, ...answers.map((answer) => answer.serverOs)),
                  gateScriptEnvironments: answers.flatMap(
                    (answer) => answer.gateScriptEnvironments,
                  ),
                },
              ],
            ] as const;
          },
        ),
      );
    }),
  );

  const across: SettingsDataApi.SettingsDataApi["Service"] = {
    ...primary,
    updateSettings: (patch) =>
      everywhere((api) => api.updateSettings(patch)).pipe(
        Effect.flatMap((answers) => {
          const own = answers[0];
          return own === undefined ? primary.updateSettings(patch) : Effect.succeed(own.value);
        }),
      ),
    // Rows name their environment, so each environment's rows are listed as they are.
    archiveSnapshot: everywhere((api) => api.archiveSnapshot).pipe(
      Effect.map((answers) => ({
        projects: answers.flatMap(({ value }) => value.projects),
        threads: answers.flatMap(({ value }) => value.threads),
      })),
    ),
    updateProject: (input) => on(input.environmentId, (api) => api.updateProject(input)),
    deleteProject: (project) => on(project.environmentId, (api) => api.deleteProject(project)),
    layoutCommands: (project) => on(project.environmentId, (api) => api.layoutCommands(project)),
    approveLayoutCommand: (input) =>
      on(input.project.environmentId, (api) => api.approveLayoutCommand(input)),
    // A project's folder is a path on its own environment.
    projectFileScripts: (cwd, project) =>
      project === undefined
        ? primary.projectFileScripts(cwd)
        : on(project.environmentId, (api) => api.projectFileScripts(cwd, project)),
    searchImages: (input) =>
      input.project === undefined
        ? primary.searchImages(input)
        : on(input.project.environmentId, (api) => api.searchImages(input)),
    unarchiveThread: (thread) => on(thread.environmentId, (api) => api.unarchiveThread(thread)),
    deleteThread: (thread) => on(thread.environmentId, (api) => api.deleteThread(thread)),
    scheduledTasks,
    upsertScheduledTask: (input, secret) =>
      on(input.environmentId, (api) => api.upsertScheduledTask(input, secret)),
    setScheduledTaskEnabled: (input) =>
      on(input.task.environmentId, (api) => api.setScheduledTaskEnabled(input)),
    runScheduledTaskNow: (task) => on(task.environmentId, (api) => api.runScheduledTaskNow(task)),
    deleteScheduledTask: (task) => on(task.environmentId, (api) => api.deleteScheduledTask(task)),
    rotateWebhookToken: (task) => on(task.environmentId, (api) => api.rotateWebhookToken(task)),
    webhookDeliveries: (task) => on(task.environmentId, (api) => api.webhookDeliveries(task)),
    webhookDelivery: (input) => on(input.task.environmentId, (api) => api.webhookDelivery(input)),
  };
  return Context.make(SettingsDataApi.SettingsDataApi, across).pipe(
    Context.add(PrimarySettingsDataApi, primary),
  );
});

/**
 * The primary's SettingsDataApi widened to every connected environment, for the "All
 * environments" Settings scope: archived threads and scheduled tasks list every environment's
 * (each row names its environment), actions on one (and reads of a project's folder) go
 * to its environment, and settings writes go to all of them, as apps/web's scoped settings do. Everything else reads the primary.
 */
export const layer = Layer.effectContext(make);
