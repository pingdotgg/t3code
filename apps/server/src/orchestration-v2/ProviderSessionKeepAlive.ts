import type { OrchestrationV2ProviderRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class ProviderSessionKeepAlive extends Context.Service<
  ProviderSessionKeepAlive,
  {
    /** A reason to keep the provider session open, or null to let the idle release proceed. */
    readonly holdReason: (input: {
      readonly nativeThreads: ReadonlyArray<OrchestrationV2ProviderRef>;
    }) => Effect.Effect<string | null>;
  }
>()("t3/orchestration-v2/ProviderSessionKeepAlive") {}
