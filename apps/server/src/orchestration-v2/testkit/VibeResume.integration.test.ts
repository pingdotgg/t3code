import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { makeVibeAdapterV2 } from "@t3tools/provider-vibe/server";
import { VibeSettings } from "@t3tools/provider-vibe/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { runOrchestratorV2Scenario } from "./OrchestratorScenario.ts";
import { layerWithRegistry } from "./ProviderReplayHarness.ts";
import { materializeFixtureInput, projectionFor } from "./fixtures/shared.ts";
import transcript from "./fixtures/provider_thread_resume/vibe_transcript.json" with { type: "json" };

const decodeVibeSettings = Schema.decodeSync(VibeSettings);
const driver = ProviderDriverKind.make("vibe");
const instanceId = ProviderInstanceId.make("vibe");

it.effect(
  "replays a recorded Vibe resume through orchestration and keeps each reply on its run",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-vibe-replay-" })
        .pipe(Effect.orDie);
      // Recorded against Vibe 3.2.1 with a local model and an isolated Vibe home.
      const binaryPath = writeFakeCli({
        directory,
        name: "vibe-app-server",
        env: { T3_VIBE_REPLAY: JSON.stringify(transcript) },
        source: `
import { createInterface } from "node:readline";
const fixture = JSON.parse(process.env.T3_VIBE_REPLAY);
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let phase;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      reply(fixture.first.initialize);
      break;
    case "session/start":
      phase = fixture.first;
      reply(phase.opened);
      break;
    case "session/resume":
      phase = fixture.second;
      reply(phase.opened);
      break;
    case "session/history/list":
      reply(phase.history ?? { items: [] });
      break;
    case "turn/start":
      for (const frame of phase.turn) {
        if ("id" in frame) reply(frame.result);
        else send(frame);
      }
      break;
    default:
      reply({});
  }
}
`,
      });
      const name = "provider-thread-resume/vibe";
      const scenario = yield* materializeFixtureInput({
        scenario: name,
        driver,
        modelSelection: { instanceId, model: "fixture" },
        fixtureInput: {
          steps: [
            { type: "message", text: "First prompt." },
            { type: "advance_clock", duration: "31 minutes", releasesProviderSession: true },
            { type: "message", text: "Second prompt." },
          ],
        },
      });
      const adapterLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
        makeVibeAdapterV2({
          instanceId,
          settings: decodeVibeSettings({ binaryPath }),
          environment: process.env,
        }).pipe(Effect.map((adapter) => [adapter])),
      ).pipe(
        Layer.provide(TestProviderHost.layer()),
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto, IdAllocator.layer),
        ),
      );
      const result = yield* runOrchestratorV2Scenario({ ...scenario, name }).pipe(
        Effect.provide(layerWithRegistry({ name }, adapterLayer)),
      );
      const projection = projectionFor(result, scenario.projectionThreadIds[0]!);
      const replies = projection.messages.filter((message) => message.role === "assistant");
      expect(replies.map((reply) => reply.text)).toEqual([
        "First recorded reply.",
        "Second recorded reply.",
      ]);
      expect(replies.map((reply) => reply.runId)).toEqual(projection.runs.map((run) => run.id));
      expect(projection.providerThreads).toHaveLength(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto, IdAllocator.layer),
      ),
    ),
);
