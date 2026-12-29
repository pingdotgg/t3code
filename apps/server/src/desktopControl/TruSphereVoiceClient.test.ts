import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as KevBinding from "../bots/KevBinding.ts";
import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { startMockGeminiLiveServer } from "./MockGeminiLiveServer.ts";
import * as TruSphereVoiceClient from "./TruSphereVoiceClient.ts";

const mockTruSphere = (allowed: boolean) =>
  Effect.acquireRelease(
    Effect.promise(() => startMockGeminiLiveServer({ allowed })),
    (mock) => Effect.promise(() => mock.close()),
  );

const clientFor = (baseUrl: string) =>
  TruSphereVoiceClient.layer.pipe(
    Layer.provide(KevBinding.layer),
    Layer.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        ServerSettings.ServerSettingsService.layerTest(),
        ServerSecretStore.layer,
        ConfigProvider.layer(ConfigProvider.fromUnknown({ TANDEM_VOICE_MOCK_URL: baseUrl })),
      ),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-tandem-voice-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.build,
    Effect.map((context) => Context.get(context, TruSphereVoiceClient.TruSphereVoiceClient)),
  );

describe("TruSphereVoiceClient", () => {
  it.effect("checks availability, gets a session grant and reports usage", () =>
    Effect.gen(function* () {
      const mock = yield* mockTruSphere(true);
      const client = yield* clientFor(mock.baseUrl);

      const availability = yield* client.getAvailability({ fresh: true });
      expect(availability.allowed).toBe(true);
      expect(availability.providers[0]?.defaultModel).toBe("gemini-live-1");

      const grant = yield* client.createSession({ provider: "gemini_live" });
      expect(grant.authMode).toBe("ephemeral_token");
      expect(grant.token).toMatch(/^auth_tokens\/mock_/);

      const usage = yield* client.reportUsage(grant.sessionId, {
        durationSeconds: 45,
        audioInputTokens: 1200,
        audioCachedInputTokens: 400,
        textInputTokens: 300,
        textCachedInputTokens: 100,
        audioOutputTokens: 600,
        textOutputTokens: 150,
        closed: true,
        closeReason: "user_stopped",
      });
      expect(Option.isSome(usage)).toBe(true);
      expect(mock.usageReports.map((report) => report.sessionId)).toEqual([grant.sessionId]);
    }),
  );

  it.effect("reports unavailable and refuses a session when TruSphere denies access", () =>
    Effect.gen(function* () {
      const mock = yield* mockTruSphere(false);
      const client = yield* clientFor(mock.baseUrl);

      const availability = yield* client.getAvailability({ fresh: true });
      expect(availability).toEqual({
        allowed: false,
        reason: "feature_disabled",
        providers: [],
      });

      const error = yield* Effect.flip(client.createSession({ provider: "gemini_live" }));
      expect(error.code).toBe("VOICE_NOT_ALLOWED");
    }),
  );
});
