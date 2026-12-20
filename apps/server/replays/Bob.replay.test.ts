import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe } from "@effect/vitest";

import { BobOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/BobAdapter.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

describe("Bob replay fixtures", () => {
  itRunsReplayFixtures("bob", (input) =>
    runReplayFixture({ ...input, harness: BobOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
