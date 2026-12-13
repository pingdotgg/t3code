import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";
import { afterAll, describe, expect, it } from "vite-plus/test";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import { BridgeAuth, layerRoutes } from "./ContextAgentModelBridge.ts";

const TEST_TOKEN = "bridge-test-token";

const antigravitySnapshot: ServerProvider = {
  driver: ProviderDriverKind.make("antigravity"),
  instanceId: ProviderInstanceId.make("default-antigravity"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  availability: "available",
  checkedAt: "2026-12-13T00:00:00.000Z",
  models: [
    {
      slug: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      supportsTextGeneration: true,
      isCustom: false,
      capabilities: createModelCapabilities({ optionDescriptors: [] }),
    },
  ],
  slashCommands: [],
  skills: [],
};

const disabledCodexSnapshot: ServerProvider = {
  ...antigravitySnapshot,
  driver: ProviderDriverKind.make("codex"),
  instanceId: ProviderInstanceId.make("default-codex"),
  enabled: false,
  models: [
    {
      ...antigravitySnapshot.models[0]!,
      slug: "gpt-5.4",
      name: "GPT 5.4",
    },
  ],
};

const contextAgentSnapshot: ServerProvider = {
  ...antigravitySnapshot,
  driver: ProviderDriverKind.make("contextAgent"),
  instanceId: ProviderInstanceId.make("contextAgent"),
};

const stubInstance = (driver: string, snapshot: ServerProvider): ProviderInstance => {
  const driverKind = ProviderDriverKind.make(driver);
  const die = () => Effect.die("unused");
  return {
    instanceId: snapshot.instanceId,
    driverKind,
    continuationIdentity: { driverKind, continuationKey: snapshot.instanceId },
    displayName: undefined,
    enabled: snapshot.enabled,
    snapshot: {
      getSnapshot: Effect.succeed(snapshot),
    } as ProviderInstance["snapshot"],
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {
      generateTranscriptionPostProcessing: die,
      generateCommitMessage: die,
      generatePrContent: die,
      generateBranchName: die,
      generateThreadTitle: die,
      generateReviewGuide: die,
    },
  };
};

describe("ContextAgentModelBridge", () => {
  const capturedPrompts: Array<{ readonly model: string; readonly prompt: string }> = [];
  let nextReply = "Hello from Antigravity";

  const makeHandler = () => {
    const allInstances: ReadonlyArray<ProviderInstance> = [
      stubInstance("antigravity", antigravitySnapshot),
      stubInstance("codex", disabledCodexSnapshot),
      stubInstance("contextAgent", contextAgentSnapshot),
    ];
    const unsupportedTextOp = () => Effect.die("unused");

    const layerApp = layerRoutes.pipe(
      Layer.provide(Layer.succeed(BridgeAuth, { token: TEST_TOKEN })),
      Layer.provide(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          listInstances: Effect.succeed(allInstances),
          getInstance: (id) => Effect.succeed(allInstances.find((item) => item.instanceId === id)),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.die("unused"),
        }),
      ),
      Layer.provide(
        ServerSettings.ServerSettingsService.layerTest({
          textGenerators: {
            [ProviderInstanceId.make("local-tg")]: {
              kind: "openaiCompatible",
              label: "Local TG",
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKey: "unused",
              enabled: true,
            },
          },
        }),
      ),
      Layer.provide(
        Layer.succeed(TextGenerators.TextGenerators, {
          runner: () => Effect.undefined,
          listModels: () =>
            Effect.succeed({
              models: [{ id: "llama-3.3", name: "Llama 3.3" }],
            }),
        }),
      ),
      Layer.provide(
        Layer.succeed(TextGeneration.TextGeneration, {
          generateCommitMessage: unsupportedTextOp,
          generatePrContent: unsupportedTextOp,
          generateBranchName: unsupportedTextOp,
          generateThreadTitle: unsupportedTextOp,
          generateReviewGuide: unsupportedTextOp,
          generateTranscriptionPostProcessing: (input) =>
            Effect.sync(() => {
              capturedPrompts.push({
                model: `${input.modelSelection.instanceId}/${input.modelSelection.model}`,
                prompt: input.prompt,
              });
              return { transcription: nextReply };
            }),
        }),
      ),
      Layer.provide(NodeServices.layer),
    );
    return HttpRouter.toWebHandler(layerApp, { disableLogger: true });
  };

  const web = makeHandler();
  afterAll(async () => {
    await web.dispose();
  });

  const authHeaders = {
    authorization: `Bearer ${TEST_TOKEN}`,
    "content-type": "application/json",
  };

  it("rejects browser Origin and invalid bearer tokens", async () => {
    const withOrigin = await web.handler(
      new Request("http://127.0.0.1/api/context-agent/bridge/v1/models", {
        headers: { origin: "https://evil.example", ...authHeaders },
      }),
    );
    expect(withOrigin.status).toBe(403);

    const unauthorized = await web.handler(
      new Request("http://127.0.0.1/api/context-agent/bridge/v1/models"),
    );
    expect(unauthorized.status).toBe(401);
  });

  it("lists enabled provider and text generator models with context_length", async () => {
    const response = await web.handler(
      new Request("http://127.0.0.1/api/context-agent/bridge/v1/models", {
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: Array<{ id: string; context_length: number }> };
    expect(body.data.map((m) => m.id)).toEqual([
      "default-antigravity/gemini-2.5-pro",
      "local-tg/llama-3.3",
    ]);
    expect(body.data.every((m) => m.context_length === 200_000)).toBe(true);
  });

  it("serves non-streaming chat completions over TextGeneration", async () => {
    nextReply = "OK";
    const response = await web.handler(
      new Request("http://127.0.0.1/api/context-agent/bridge/v1/chat/completions", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "default-antigravity/gemini-2.5-pro",
          messages: [{ role: "user", content: "Reply OK" }],
          stream: false,
        }),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
    };
    expect(body.choices[0]?.message.content).toBe("OK");
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(capturedPrompts.at(-1)?.model).toBe("default-antigravity/gemini-2.5-pro");
  });

  it("streams OpenAI SSE chunks and parses <tool_call> tags when tools are provided", async () => {
    nextReply =
      'Let me check.\n<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>';
    const response = await web.handler(
      new Request("http://127.0.0.1/api/context-agent/bridge/v1/chat/completions", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "default-antigravity/gemini-2.5-pro",
          messages: [{ role: "user", content: "Read README.md" }],
          tools: [
            {
              type: "function",
              function: {
                name: "read_file",
                description: "Read a file",
                parameters: { type: "object", properties: { path: { type: "string" } } },
              },
            },
          ],
          stream: true,
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await response.text();
    expect(sseText).toContain("data: [DONE]");
    const dataLines = sseText
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice("data: ".length)));
    expect(dataLines[0]?.choices?.[0]?.delta?.content).toBe("Let me check.");
    expect(dataLines[0]?.choices?.[0]?.delta?.tool_calls?.[0]).toEqual({
      index: 0,
      id: "call_0",
      type: "function",
      function: {
        name: "read_file",
        arguments: '{"path":"README.md"}',
      },
    });
    expect(dataLines[1]?.choices?.[0]?.finish_reason).toBe("tool_calls");
  });
});
