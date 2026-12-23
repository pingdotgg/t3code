import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId, IsoDateTime, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  VoiceLiveSessionId,
  VoiceLiveStartSessionInput,
  VoiceLiveStartSessionResult,
  type VoiceBridgeSnapshot,
} from "@t3tools/contracts/voiceBridge";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import * as GptLiveBroker from "./GptLiveBroker.ts";
import * as VoiceBridge from "./VoiceBridge.ts";
import { buildBridgePromptContext, VOICE_BRIDGE_TOOL_DEFINITIONS } from "./VoiceBridgeHelpers.ts";

const OWNER = AuthSessionId.make("auth-sess-owner");
const decodeStart = Schema.decodeEffect(VoiceLiveStartSessionInput);
const encodeResult = Schema.encodeEffect(VoiceLiveStartSessionResult);

const SNAPSHOT: VoiceBridgeSnapshot = {
  revision: 1,
  capturedAt: IsoDateTime.make("2026-12-19T10:00:00.000Z"),
  activeProjectId: ProjectId.make("proj-1"),
  projects: [
    {
      projectId: ProjectId.make("proj-1"),
      title: "T3 Code",
      workspaceBasename: "t3code",
      active: true,
    },
  ],
  threads: [],
  pendingConfirmations: [],
};

const makeBrokerLayer = (options: {
  readonly enabled?: boolean;
  readonly openAiKey?: string;
  readonly handler?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>;
}) => {
  const openedSessions: Array<{ readonly sessionId: string; readonly ownerSessionId: string }> = [];
  const closedSessions: Array<string> = [];

  const bridgeLayer = Layer.succeed(VoiceBridge.VoiceBridge, {
    toolDefinitions: VOICE_BRIDGE_TOOL_DEFINITIONS,
    buildPromptContext: buildBridgePromptContext,
    previewSnapshot: () => Effect.succeed(SNAPSHOT),
    openSession: ({ sessionId, ownerSessionId }) => {
      openedSessions.push({ sessionId, ownerSessionId });
      return Effect.succeed(SNAPSHOT);
    },
    executeTool: () => Effect.die("unused"),
    streamEvents: () => Stream.empty,
    closeSession: (sessionId) => {
      closedSessions.push(sessionId);
      return Effect.succeed({ closed: true });
    },
  });

  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      options.handler
        ? options.handler(request)
        : Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  session: { id: "live-sess-upstream" },
                  transport: { type: "webrtc", sdp: "v=0\r\nanswer-sdp" },
                }),
                { status: 201, headers: { "content-type": "application/json" } },
              ),
            ),
          ),
    ),
  );

  const settingsLayer = ServerSettings.layerTest({
    voiceLiveEnabled: options.enabled ?? true,
    cloudSpeechCredentials: {
      openai: options.openAiKey ?? "sk-test-12345",
      xai: "",
      openrouter: "",
      elevenlabs: "",
    },
  });

  const resolverLayer = Layer.succeed(
    SecretResolver.SecretResolver,
    SecretResolver.SecretResolver.of({
      read: (references) => Effect.succeed(references.map(() => undefined)),
      invalidate: () => Effect.void,
      label: () => Effect.succeed("test"),
    }),
  );

  const layer = GptLiveBroker.layer.pipe(
    Layer.provide(bridgeLayer),
    Layer.provide(httpLayer),
    Layer.provide(settingsLayer),
    Layer.provide(resolverLayer),
  );

  return { layer, openedSessions, closedSessions };
};

describe("GptLiveBroker", () => {
  it.effect("refuses session creation when voiceLiveEnabled is off", () =>
    Effect.gen(function* () {
      const { layer } = makeBrokerLayer({ enabled: false });
      const result = yield* Effect.gen(function* () {
        const broker = yield* GptLiveBroker.GptLiveBroker;
        return yield* broker.startSession({ offerSdp: "v=0\r\noffer" }, OWNER);
      }).pipe(Effect.provide(layer), Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure" && result.failure._tag === "VoiceBridgeError") {
        assert.equal(result.failure.reason, "disabled");
      } else {
        assert.fail("Expected VoiceBridgeError");
      }
    }),
  );

  it.effect("refuses session creation when no OpenAI key is configured", () =>
    Effect.gen(function* () {
      const { layer } = makeBrokerLayer({ openAiKey: "" });
      const result = yield* Effect.gen(function* () {
        const broker = yield* GptLiveBroker.GptLiveBroker;
        return yield* broker.startSession({ offerSdp: "v=0\r\noffer" }, OWNER);
      }).pipe(Effect.provide(layer), Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure" && result.failure._tag === "VoiceBridgeError") {
        assert.equal(result.failure.reason, "missing-key");
      } else {
        assert.fail("Expected VoiceBridgeError");
      }
    }),
  );

  it.effect("mints a GPT-Live session with Responses delegation and all 7 bridge tools", () =>
    Effect.gen(function* () {
      const offerSdp = "v=0\r\na=sendrecv\r\n";
      const answerSdp = "v=0\r\na=recvonly\r\n";
      let seenAuthHeader: string | undefined;
      let seenBody: Record<string, unknown> | undefined;

      const { layer, openedSessions } = makeBrokerLayer({
        handler: (request) => {
          seenAuthHeader = request.headers.authorization;
          if (request.body._tag === "Uint8Array") {
            seenBody = JSON.parse(new TextDecoder().decode(request.body.body)) as Record<
              string,
              unknown
            >;
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  session: { id: "live-sess-42" },
                  transport: { type: "webrtc", sdp: answerSdp },
                }),
                { status: 201, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        },
      });

      const created = yield* Effect.gen(function* () {
        const broker = yield* GptLiveBroker.GptLiveBroker;
        const input = yield* decodeStart({ offerSdp });
        return yield* encodeResult(yield* broker.startSession(input, OWNER));
      }).pipe(Effect.provide(layer));

      assert.equal(created.sessionId, VoiceLiveSessionId.make("live-sess-42"));
      assert.equal(created.frontendKind, "gpt-live");
      assert.deepEqual(seenBody?.transport, { type: "webrtc", sdp: offerSdp });
      assert.equal(created.answerSdp, answerSdp);
      assert.deepEqual(openedSessions, [{ sessionId: "live-sess-42", ownerSessionId: OWNER }]);
      assert.equal(seenAuthHeader, "Bearer sk-test-12345");

      const session = seenBody?.session as {
        model: string;
        delegation: { type: string; responses: { tools: Array<{ name: string }> } };
      };
      assert.equal(session.model, "gpt-live-1.2");
      assert.equal(session.delegation.type, "responses");
      assert.equal(session.delegation.responses.tools.length, 7);
    }),
  );

  it.effect("maps upstream 401 to rejected-key and 429 to upstream-unavailable safely", () =>
    Effect.gen(function* () {
      const { layer: layer401 } = makeBrokerLayer({
        openAiKey: "sk-secret-do-not-leak",
        handler: (request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("sk-secret-do-not-leak rejected", { status: 401 }),
            ),
          ),
      });
      const result401 = yield* Effect.gen(function* () {
        const broker = yield* GptLiveBroker.GptLiveBroker;
        return yield* broker.startSession({ offerSdp: "v=0\r\noffer" }, OWNER);
      }).pipe(Effect.provide(layer401), Effect.result);

      assert.equal(result401._tag, "Failure");
      if (result401._tag === "Failure" && result401.failure._tag === "VoiceBridgeError") {
        assert.equal(result401.failure.reason, "rejected-key");
        assert.isFalse(result401.failure.message.includes("sk-secret-do-not-leak"));
      } else {
        assert.fail("Expected VoiceBridgeError");
      }

      const { layer: layer429 } = makeBrokerLayer({
        handler: (request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("rate limited", { status: 429 })),
          ),
      });
      const result429 = yield* Effect.gen(function* () {
        const broker = yield* GptLiveBroker.GptLiveBroker;
        return yield* broker.startSession({ offerSdp: "v=0\r\noffer" }, OWNER);
      }).pipe(Effect.provide(layer429), Effect.result);

      assert.equal(result429._tag, "Failure");
      if (result429._tag === "Failure" && result429.failure._tag === "VoiceBridgeError") {
        assert.equal(result429.failure.reason, "upstream-unavailable");
      } else {
        assert.fail("Expected VoiceBridgeError");
      }
    }),
  );
});
