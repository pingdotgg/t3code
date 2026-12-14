import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { TrogonAiOrchestratorReplayHarness } from "../Adapters/TrogonAiAdapterV2.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "./ProviderReplayFixtures.ts";

describe("TrogonAI replay fixtures", () => {
  itRunsReplayFixtures("trogonai", (input) =>
    runReplayFixture({ ...input, harness: TrogonAiOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
