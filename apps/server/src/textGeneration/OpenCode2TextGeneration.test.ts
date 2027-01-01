import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeURL from "node:url";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as OpenCode2AdapterTestkit from "../orchestration-v2/Adapters/OpenCode2Adapter.testkit.ts";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as OpenCode2TextGeneration from "@t3tools/provider-opencode/server/v2/textGeneration";
import { OPENCODE2_TITLE_GENERATION } from "./OpenCode2TextGeneration.fixture.ts";

const layer = TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer));
const modelCatalog = {
  location: { directory: "/work" },
  data: [
    {
      id: "big-pickle",
      modelID: "big-pickle",
      providerID: "opencode",
      family: "big-pickle",
      name: "Big Pickle",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {},
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1760659200000 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200000, output: 32000 },
    },
  ],
};

it.layer(layer)("OpenCode2TextGeneration", (it) => {
  it.effect("generates a title in a temporary session on the free tier and removes it", () =>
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
      const server = yield* OpenCode2AdapterTestkit.replayServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
          version: "2.0.18",
          scenario: "opencode2_title_generation",
          entries: [...OPENCODE2_TITLE_GENERATION, { type: "runtime_exit", status: "success" }],
        },
        { onPrompt: (input) => prompts.push(input) },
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
      assert.deepInclude(prompts[0], {
        files: [{ uri: NodeURL.pathToFileURL(screenshotPath).href, name: "screen.png" }],
      });
    }),
  );

  it.effect("times out when the prompt request and its interrupt never answer", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const prompted = yield* Deferred.make<void>();
      const server = yield* OpenCode2AdapterTestkit.replayServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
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

  it.effect.each([
    {
      error: {
        type: "provider.free-limit",
        message:
          "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
        status: 429,
      },
      detail: /usage limit/i,
      usageLimit: true,
    },
    {
      error: {
        type: "provider.unknown",
        message:
          "You've hit your weekly limit · resets 9pm (Europe/Paris) Resets at 2026-11-02T20:00:00.000Z.",
      },
      detail: /could not generate/,
      usageLimit: true,
    },
    {
      error: { type: "provider.unknown", message: "You've hit your per-minute rate limit." },
      detail: /could not generate/,
      usageLimit: undefined,
    },
    {
      error: { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 },
      detail: /rate limit/,
      usageLimit: undefined,
    },
  ])("reports $error.type with usageLimit=$usageLimit", ({ error, detail, usageLimit }) =>
    Effect.gen(function* () {
      const started = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.execution.started",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterTestkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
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
                  error,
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
      assert.match(failure.detail, detail);
      assert.equal(failure.usageLimit, usageLimit);
    }),
  );

  // regression: #69424
  it.effect("retries once a cold server has discovered the selected model", () =>
    Effect.gen(function* () {
      const started = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.execution.started",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterTestkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_cold_model",
        entries: [
          ...OPENCODE2_TITLE_GENERATION.slice(0, started + 1),
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0f137a9ce001qLIAQz6psEXDM5",
                created: 1790753352142,
                type: "session.execution.failed",
                data: {
                  sessionID: sessionId,
                  error: {
                    type: "provider.no-route",
                    message: "Model unavailable: opencode/big-pickle",
                  },
                },
                durable: { aggregateID: sessionId, seq: 3, version: 1 },
              },
            },
          },
          ...OPENCODE2_TITLE_GENERATION.slice(-2),
          { type: "expect_outbound", frame: { type: "model.list", input: "<any>" } },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "model.list", data: modelCatalog },
          },
          ...OPENCODE2_TITLE_GENERATION,
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const title = yield* textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "fix the login redirect loop after oauth",
        modelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/big-pickle",
        },
      });
      assert.equal(title.title, "Fix OAuth Login Redirect Loop");
    }),
  );
});
