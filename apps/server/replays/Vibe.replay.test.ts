import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { makeVibeAdapter } from "@t3tools/provider-vibe/server";
import { VibeSettings } from "@t3tools/provider-vibe/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { runOrchestratorV2Scenario } from "../testkit/OrchestratorScenario.ts";
import { layerWithRegistry } from "../testkit/ProviderReplayHarness.ts";
import { materializeFixtureInput, projectionFor } from "../testkit/fixtures/shared.ts";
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
      const transcript = yield* fs.readFileString(
        `${import.meta.dirname}/../testkit/fixtures/provider_thread_resume/vibe_transcript.ndjson`,
      );
      // Recorded against Vibe 3.2.1 with a local model and an isolated Vibe home.
      const binaryPath = writeFakeCli({
        directory,
        name: "vibe-app-server",
        env: { T3_VIBE_REPLAY: transcript },
        source: `
import { createInterface } from "node:readline";
const fixture = process.env.T3_VIBE_REPLAY.trimEnd().split("\\n").map((line) => JSON.parse(line));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const startedSessionId = fixture.find((record) => record.method === "session/start").result.state
  .session.id;
let phase = "first";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  if (method === "session/resume" || method === "turn/start") {
    if (params?.sessionId !== startedSessionId) {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown session." } });
      continue;
    }
  }
  if (method === "session/resume") phase = "second";
  const records = fixture.filter((record) => record.phase === phase && record.method === method);
  if (records.length === 0) reply({});
  for (const record of records) {
    const frame = record.frame;
    if (frame === undefined) reply(record.result);
    else if ("id" in frame) reply(frame.result);
    else send(frame);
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
          runtimeMode: "approval-required",
          steps: [
            { type: "message", text: "First prompt." },
            { type: "advance_clock", duration: "31 minutes", releasesProviderSession: true },
            { type: "message", text: "Second prompt." },
          ],
        },
      });
      const adapterLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
        makeVibeAdapter({
          instanceId,
          settings: decodeVibeSettings({ binaryPath }),
          environment: process.env,
        }).pipe(Effect.map((adapter) => [adapter])),
      ).pipe(
        Layer.provide(TestProviderHost.layer()),
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, IdAllocator.layer).pipe(
            Layer.provideMerge(NodeCrypto.layerSecureRandom),
          ),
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
        Layer.mergeAll(NodeServices.layer, IdAllocator.layer).pipe(
          Layer.provideMerge(NodeCrypto.layerSecureRandom),
        ),
      ),
    ),
);
