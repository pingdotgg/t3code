import * as Command from "effect/ui/Command";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as ComposerApi from "../../services/ComposerApi.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import * as T3Server from "../../services/T3Server.ts";
import { makeInEnvironment } from "./paletteEnvironment.ts";

export const TRIAGE_CLI_COMMAND = "npx t3 triage";

/** What the palette needs to know about the environment on screen. */
export const EnvironmentFeatures = Schema.Struct({
  environmentId: EnvironmentId,
  /** The server config loaded, so thread pull request links are supported. */
  loaded: Schema.Boolean,
  triage: Schema.Boolean,
});
export type EnvironmentFeatures = typeof EnvironmentFeatures.Type;

/** The capabilities of `environmentId`, as its config changes. */
export const environmentFeatures = (
  environmentId: EnvironmentId,
): Stream.Stream<
  EnvironmentFeatures,
  never,
  ServerConfig.ServerConfig | EnvironmentServices.EnvironmentServices
> => {
  const features = Stream.unwrap(
    Effect.map(Effect.service(ServerConfig.ServerConfig), (service) =>
      service.config.pipe(
        ServerConfig.selectConfig(
          ["environment"],
          (config) => config.environment.capabilities.triage === true,
        ),
        Stream.changes,
        Stream.map((triage): EnvironmentFeatures => ({ environmentId, loaded: true, triage })),
      ),
    ),
  ).pipe(Stream.catch(() => Stream.empty));
  return features.pipe(EnvironmentServices.streamInEnvironment(environmentId));
};

// oxlint-disable-next-line t3code/no-untranslated-copy -- client label sent to the server, not UI copy
const CLIENT = { label: "T3 Code Web", surface: "web", webDeployment: "server" } as const;

const errorText = (error: unknown) =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

/**
 * In-app `t3 triage`, as apps/web's useStartTriage: the server writes the session files, then a
 * No project thread opens with the playbook linked in its draft. Nothing is sent; the user picks
 * a model and describes the problem.
 */
export class StartTriage extends Command.Service<StartTriage>()("palette/StartTriage", {
  args: { environmentId: EnvironmentId },
  success: Schema.Union([
    Schema.TaggedStruct("Started", { thread: ScopedThreadRef }),
    Schema.TaggedStruct("Failed", { description: Schema.String }),
  ]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const drafts = yield* ComposerApi.ComposerApi;
      const inEnvironment = yield* makeInEnvironment;
      return ({ environmentId }) =>
        inEnvironment(
          environmentId,
          Effect.gen(function* () {
            const client = yield* Effect.flatMap(Effect.service(T3Rpc.T3Rpc), (rpc) => rpc.client);
            const { prompt } = yield* client[WS_METHODS.serverPrepareTriage]({
              client: CLIENT,
            }).pipe(Effect.mapError(errorText));
            const { projectId } = yield* client[WS_METHODS.projectsEnsureScratch]({}).pipe(
              Effect.mapError(errorText),
            );
            const config = yield* Effect.flatMap(
              Effect.service(ServerConfig.ServerConfig),
              (service) => Stream.runHead(service.config),
            );
            const provider = Option.getOrUndefined(config)?.providers.find(
              (candidate) => candidate.enabled && candidate.models.length > 0,
            );
            if (provider === undefined) {
              return yield* Effect.fail(msg("T3 Code could not open a new thread."));
            }
            const server = yield* T3Server.T3Server;
            const threadId = yield* server.createThread({
              projectId,
              title: "",
              provider: provider.instanceId,
              model: provider.models[0]?.slug ?? "",
            });
            const thread = { environmentId, threadId };
            yield* drafts.saveDraft(threadKey(thread), { text: prompt, attachments: [] });
            return thread;
          }),
        ).pipe(
          Effect.match({
            onSuccess: (thread) => ({ _tag: "Started" as const, thread }),
            onFailure: (error) => ({
              _tag: "Failed" as const,
              description:
                typeof error === "string"
                  ? error || msg("An error occurred.")
                  : T3Server.t3ServerErrorText(error),
            }),
          }),
        );
    }),
  );
}
