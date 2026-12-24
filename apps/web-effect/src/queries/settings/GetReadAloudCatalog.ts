import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SpeechSynthesisCatalog, SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { ReadAloud, ReadAloudRequestError } from "../../services/ReadAloud.ts";

/**
 * The read-aloud environment's speech models and voices for `provider`, with local models' install
 * state; invalidate it after changing a model, or to follow a download.
 */
export class GetReadAloudCatalog extends Query.Service<GetReadAloudCatalog>()(
  "settings/GetReadAloudCatalog",
  {
    args: { environmentId: EnvironmentId, provider: SpeechSynthesisProvider },
    success: SpeechSynthesisCatalog,
    error: ReadAloudRequestError,
    staleTime: "0 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      return ({ environmentId, provider }) => readAloud.catalog(environmentId, provider);
    }),
  );
}
