import {
  type OrchestrationV2GenerateThreadGroupNameInput,
  OrchestrationV2GenerateThreadGroupNameError,
  ThreadGroup,
} from "@t3tools/contracts";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { titleGenerationFailureMessage } from "../orchestration-v2/ThreadTitleRegenerationService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

export class ThreadGroupNaming extends Context.Service<
  ThreadGroupNaming,
  {
    /** `currentName` when it already fits the threads. */
    readonly generate: (
      input: OrchestrationV2GenerateThreadGroupNameInput,
    ) => Effect.Effect<
      { readonly name: ThreadGroup["name"] },
      OrchestrationV2GenerateThreadGroupNameError
    >;
  }
>()("t3/textGeneration/ThreadGroupNaming") {}

const MAX_NAME_LENGTH = 80;
const isGroupName = Schema.is(ThreadGroup.fields.name);

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* TextGeneration.TextGeneration;

  return ThreadGroupNaming.of({
    generate: Effect.fn("ThreadGroupNaming.generate")(
      function* (input) {
        const settings = yield* serverSettings.getSettings;
        // Providers run in a working directory; a group spans projects, so no checkout is right.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-group-name-" });
        const { title } = yield* textGeneration.generateThreadTitle({
          cwd,
          message: "",
          // The titles are the whole context, so links in them are not looked up.
          linkedContext: "",
          groupThreadTitles: input.threadTitles,
          previousTitle: input.currentName,
          modelSelection: settings.textGenerationModelSelection,
        });
        const name = graphemePrefix(title.replace(/\p{Cc}/gu, " ").trim(), MAX_NAME_LENGTH).trim();
        // "New thread" is the title sanitizer's stand-in for an empty answer.
        return { name: name === "New thread" || !isGroupName(name) ? input.currentName : name };
      },
      Effect.scoped,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread group name generation failed", { cause }).pipe(
              Effect.andThen(
                new OrchestrationV2GenerateThreadGroupNameError({
                  message: titleGenerationFailureMessage(cause),
                  cause,
                }),
              ),
            ),
      ),
    ),
  });
});

export const layer = Layer.effect(ThreadGroupNaming, make);
