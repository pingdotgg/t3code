import * as Effect from "effect/Effect";
import { Argument, Command } from "effect/cli";
export const speechWorkerCommand = Command.make("__speech-worker", {
  mode: Argument.Literals("mode", ["discover", "model", "synthesis"]),
  moduleUrl: Argument.String("module-url").pipe(Argument.optional),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ mode, moduleUrl }) =>
    Effect.promise(async () => {
      if (mode === "synthesis")
        return (await import("../speech/localSynthesisWorker.ts")).runLocalSynthesisWorker();
      return (await import("../speech/native.ts")).runNativeSpeechWorker(
        mode,
        moduleUrl._tag === "Some" ? moduleUrl.value : undefined,
      );
    }),
  ),
);
