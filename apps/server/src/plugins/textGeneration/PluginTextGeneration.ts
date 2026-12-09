import { ProjectId, TextGenerationError } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../../serverSettings.ts";
import * as NativeTextGeneration from "../../textGeneration/TextGeneration.ts";
import type { PluginTextGeneration as TextGeneration } from "../contracts.ts";

export class PluginTextGeneration extends Context.Service<
  PluginTextGeneration,
  {
    readonly generate: (
      pluginId: string,
      input: Parameters<TextGeneration["generate"]>[0],
    ) => Effect.Effect<{ text: string }, Error>;
    readonly releasePlugin: (pluginId: string) => Effect.Effect<void>;
  }
>()("t3/plugins/textGeneration/PluginTextGeneration") {}

const releasePlugin = Effect.fn("PluginTextGeneration.releasePlugin")(() => Effect.void);

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* NativeTextGeneration.TextGeneration;

  const generate = Effect.fn("PluginTextGeneration.generate")(function* (
    _pluginId: string,
    { prompt, projectId, model }: Parameters<TextGeneration["generate"]>[0],
  ) {
    const modelSelection =
      model ??
      resolveProjectSettings(
        yield* settings.getSettings,
        projectId === undefined ? null : ProjectId.make(projectId),
      ).settings.textGenerationModelSelection;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "refresh-plugin-text-" });
    // The native transcription operation passes its prompt to the generator verbatim.
    const { transcription: text } = yield* textGeneration.generateTranscriptionPostProcessing({
      cwd,
      prompt,
      modelSelection,
    });
    if (text.trim().length === 0) {
      return yield* new TextGenerationError({
        operation: "generateTranscriptionPostProcessing",
        detail: "The text generator returned no text.",
      });
    }
    return { text };
  }, Effect.scoped);

  return PluginTextGeneration.of({ generate, releasePlugin });
});

export const layer = Layer.effect(PluginTextGeneration, make);

export const layerOffline = Layer.succeed(PluginTextGeneration, {
  generate: Effect.fn("PluginTextGeneration.generate")(() =>
    Effect.fail(
      new TextGenerationError({
        operation: "plugin.generate",
        detail: "Plugin text generation requires a running Refresh server.",
      }),
    ),
  ),
  releasePlugin,
});
