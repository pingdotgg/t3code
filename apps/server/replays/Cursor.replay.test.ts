import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { describe, it } from "@effect/vitest";

import { CursorOrchestratorReplayHarness } from "../src/orchestration-v2/Adapters/CursorAdapter.testkit.ts";
import { messageRestartInput } from "../testkit/fixtures/message_steering/input.ts";
import { assertRestartSteerOutput } from "../testkit/fixtures/message_steering/shared_output.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "../testkit/ProviderReplayFixtures.ts";

describe("Cursor replay fixtures", () => {
  itRunsReplayFixtures("cursor", (input) =>
    runReplayFixture({ ...input, harness: CursorOrchestratorReplayHarness }).pipe(
      Effect.provide(NodeCrypto.layerSecureRandom),
    ),
  );

  const cursorSteeringProvider = findReplayFixture("message_steering")?.providers.find(
    (provider) => provider.driver === "cursor",
  );
  if (cursorSteeringProvider !== undefined) {
    it.effect("executes explicit Cursor restart_active through the recorded SDK boundary", () =>
      runReplayFixture({
        fixtureName: "message_steering",
        buildInput: messageRestartInput,
        driver: {
          ...cursorSteeringProvider,
          transcriptFile: new URL(
            "../testkit/fixtures/message_steering/cursor_restart_transcript.ndjson",
            import.meta.url,
          ),
          assertOutput: assertRestartSteerOutput,
        },
        harness: CursorOrchestratorReplayHarness,
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom)),
    );
  }
});
