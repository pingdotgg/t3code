import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { TrogonAiOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/TrogonAiAdapter.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

describe("TrogonAI replay fixtures", () => {
  itRunsReplayFixtures("trogonai", (input) =>
    runReplayFixture({ ...input, harness: TrogonAiOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
