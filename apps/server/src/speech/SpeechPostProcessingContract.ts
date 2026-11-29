import type { EnvironmentSpeechPostProcessingRequest } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { SpeechOperationError } from "./SpeechServiceContract.ts";

export class SpeechPostProcessing extends Context.Service<
  SpeechPostProcessing,
  {
    readonly process: (
      input: EnvironmentSpeechPostProcessingRequest,
    ) => Effect.Effect<{ readonly text: string }, SpeechOperationError>;
  }
  // @effect-diagnostics-next-line deterministicKeys:off -- Preserve the service identity across the implementation split.
>()("t3/speech/postProcessing/SpeechPostProcessing") {}
