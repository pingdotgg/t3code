import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";
import { FX_SUPPORTED_RUNTIME_MODES } from "@t3tools/provider-fx/testing";

import { FxOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/FxAdapterV2.testkit.ts";
import { providerRuntimeMode } from "../src/orchestration-v2/RuntimePolicy.ts";
import { itRunsReplayFixtures, runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

describe("fx replay fixtures", () => {
  // Recorded where fx's snapshot offers no Full access (0.0.13), so a thread
  // set to it runs as RuntimePolicy resolves it there: Supervised.
  itRunsReplayFixtures("fx", (input) =>
    runReplayFixture({
      ...input,
      buildInput: () => {
        const fixtureInput = input.buildInput();
        return {
          ...fixtureInput,
          runtimeMode: providerRuntimeMode(
            fixtureInput.runtimeMode ?? "full-access",
            FX_SUPPORTED_RUNTIME_MODES,
          ),
        };
      },
      harness: FxOrchestratorReplayHarness,
    }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
  );
});
