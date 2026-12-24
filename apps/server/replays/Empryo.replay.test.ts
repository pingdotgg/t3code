import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { EmpryoOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/EmpryoAdapter.testkit.ts";
import { itRunsReplayFixtures, runReplayFixture } from "../testkit/ProviderReplayFixtures.ts";

describe("Empryo replay fixtures", () => {
  itRunsReplayFixtures("empryo", (input) =>
    runReplayFixture({ ...input, harness: EmpryoOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );
});
