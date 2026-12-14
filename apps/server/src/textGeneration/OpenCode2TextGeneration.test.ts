import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeURL from "node:url";
import { ChatAttachmentId, ChatImageAttachment, ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as OpenCode2AdapterV2Testkit from "../orchestration-v2/Adapters/OpenCode2AdapterV2.testkit.ts";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as OpenCode2TextGeneration from "@t3tools/provider-opencode/server/v2/textGeneration";
import { OPENCODE2_TITLE_GENERATION } from "./OpenCode2TextGeneration.fixture.ts";

const layer = TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layer)("OpenCode2TextGeneration", (it) => {
  it.effect.each([false] as const)(
    "generates a title in a temporary session on the free tier and removes it (external: %s)",
    (external) =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const fileSystem = yield* FileSystem.FileSystem;
        const image = (id: string, name: string, mimeType: string) =>
          ChatImageAttachment.make({
            type: "image",
            id: ChatAttachmentId.make(id),
            name,
            mimeType,
            sizeBytes: 4,
          });
        const screenshot = image("oc2-title-screenshot", "screen.png", "image/png");
        const missing = image("oc2-title-missing", "missing.png", "image/png");
        const unsupported = image("oc2-title-diagram", "diagram.svg", "image/svg+xml");
        const screenshotPath = host.resolveAttachmentPath(screenshot)!;
        yield* fileSystem.writeFileString(screenshotPath, "data");
        yield* fileSystem.writeFileString(host.resolveAttachmentPath(unsupported)!, "<svg/>");
        const prompts: Array<unknown> = [];
        const server = yield* OpenCode2AdapterV2Testkit.replayServer(
          {
            provider: "opencode",
            protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
            version: "2.0.18",
            scenario: "opencode2_title_generation",
            entries: [...OPENCODE2_TITLE_GENERATION, { type: "runtime_exit", status: "success" }],
          },
          { external, onPrompt: (input) => prompts.push(input) },
        );
        const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, server),
        );
        const title = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          attachments: [screenshot, missing, unsupported],
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        });
        assert.equal(title.title, "Fix OAuth Login Redirect Loop");
        if (external) {
          assert.notProperty(prompts[0], "files");
        } else {
          assert.deepInclude(prompts[0], {
            files: [{ uri: NodeURL.pathToFileURL(screenshotPath).href, name: "screen.png" }],
          });
        }
      }),
  );

  it.effect("times out when the prompt request and its interrupt never answer", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const prompted = yield* Deferred.make<void>();
      const server = yield* OpenCode2AdapterV2Testkit.replayServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
          version: "2.0.18",
          scenario: "opencode2_title_generation_stalled",
          entries: [
            subscribe!,
            connected!,
            create!,
            created!,
            {
              type: "expect_outbound",
              frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.prompt", data: "<hang>" },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.interrupt", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.interrupt", data: "<hang>" },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.remove", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.remove", data: null },
            },
            { type: "runtime_exit", status: "success" },
          ],
        },
        { onPrompt: () => Deferred.doneUnsafe(prompted, Effect.void) },
      );
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const generation = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(prompted);
      yield* TestClock.adjust("3 minutes");
      yield* TestClock.adjust("5 seconds");
      const failure = yield* Fiber.join(generation);
      assert.equal(failure.detail, "OpenCode did not finish generating in time.");
    }),
  );

  it.effect("names the reason when OpenCode's free usage limit fails the generation", () =>
    Effect.gen(function* () {
      const started = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.execution.started",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterV2Testkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_free_limit",
        entries: [
          ...OPENCODE2_TITLE_GENERATION.slice(0, started + 1),
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                created: 1790753352142,
                type: "session.execution.failed",
                data: {
                  sessionID: sessionId,
                  error: {
                    type: "provider.free-limit",
                    message:
                      "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
                    status: 429,
                  },
                },
                durable: { aggregateID: sessionId, seq: 3, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip);
      assert.notEqual(failure.detail, "OpenCode could not generate the text.");
      assert.match(failure.detail, /usage limit/i);
    }),
  );

  it.effect.each(["discovered", "still missing", "already started", "before prompt"] as const)(
    "retries a missing model once, before any step, after a catalog update (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const early = scenario === "before prompt";
        const updated = {
          type: "emit_inbound",
          frame: {
            type: "sdk.event",
            event: {
              id: "evt_0f137a9ce001qLIAQz6psEXDM5",
              created: 1790753352143,
              type: "model.updated",
              location: { directory: process.cwd() },
              data: {},
            },
          },
        } as const;
        const failedAttempt = (afterStep: boolean) => {
          const label = afterStep ? "session.step.started" : "session.execution.started";
          const started = OPENCODE2_TITLE_GENERATION.findIndex(
            (entry) => "label" in entry && entry.label === label,
          );
          const sessionID = "ses_f0ec85cf6ffebfalpvV2E9nocu";
          // Replay discovery while session.create is still in flight.
          return [
            ...OPENCODE2_TITLE_GENERATION.slice(0, 3),
            ...(early ? [updated] : []),
            ...OPENCODE2_TITLE_GENERATION.slice(3, started + 1),
            {
              type: "emit_inbound",
              frame: {
                type: "sdk.event",
                event: {
                  id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                  created: 1790753352142,
                  type: "session.execution.failed",
                  data: {
                    sessionID,
                    error: {
                      type: "provider.no-route",
                      message: "Model unavailable: opencode/big-pickle",
                    },
                  },
                  durable: { aggregateID: sessionID, seq: afterStep ? 6 : 3, version: 1 },
                },
              },
            },
            ...(early ? [] : [updated]),
            ...OPENCODE2_TITLE_GENERATION.slice(-2),
          ] as const;
        };
        const retry =
          scenario === "discovered"
            ? OPENCODE2_TITLE_GENERATION
            : scenario === "still missing"
              ? failedAttempt(false)
              : [];
        const prompted = yield* Deferred.make<void>();
        const server = yield* OpenCode2AdapterV2Testkit.replayServer(
          {
            provider: "opencode",
            protocol: OpenCode2AdapterV2Testkit.OPENCODE2_HTTP_PROTOCOL,
            version: "2.0.18",
            scenario: "opencode2_title_generation_model_unavailable",
            entries: [
              ...failedAttempt(scenario === "already started"),
              ...retry,
              { type: "runtime_exit", status: "success" },
            ],
          },
          {
            beforeResponse: (path) =>
              early && path === "/api/session" ? TestClock.adjust("4 seconds") : Effect.void,
            onPrompt: () => Deferred.doneUnsafe(prompted, Effect.void),
          },
        );
        const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, server),
        );
        const generation = textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        });
        if (scenario === "discovered") {
          assert.equal((yield* generation).title, "Fix OAuth Login Redirect Loop");
        } else {
          const failed = yield* generation.pipe(Effect.flip, Effect.forkScoped);
          if (early) {
            yield* Deferred.await(prompted);
            yield* TestClock.adjust("3 seconds");
          }
          const failure = yield* Fiber.join(failed);
          assert.equal(
            failure.detail,
            "The selected model is not available in OpenCode yet. Try again or choose another model.",
          );
        }
      }),
  );
});
