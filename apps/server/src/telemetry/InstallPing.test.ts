import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isTelemetryIdHash } from "@t3tools/shared/telemetryId";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as InstallPing from "./InstallPing.ts";

const SentPing = Schema.fromJsonString(
  Schema.Struct({
    installId: Schema.String,
    version: Schema.String,
    os: Schema.String,
    arch: Schema.String,
    mode: Schema.String,
    channel: Schema.String,
    buildKind: Schema.String,
    internal: Schema.Boolean,
  }),
);
type SentPing = typeof SentPing.Type;
const decodeSentPing = Schema.decodeEffect(SentPing);

const POLICY_OFF: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { telemetry: false },
};

const runServer = <A, E>(
  baseDir: string,
  use: (services: {
    readonly ping: InstallPing.InstallPing["Service"];
    readonly analytics: AnalyticsService.AnalyticsService["Service"];
    readonly config: ServerConfig.ServerConfig["Service"];
  }) => Effect.Effect<A, E>,
  options: {
    readonly config?: Record<string, unknown>;
    readonly hostEnv?: NodeJS.ProcessEnv;
    readonly mode?: "desktop" | "web";
    readonly policy?: ManagedPolicyDocument;
    readonly status?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const sent: Array<{ readonly url: string; readonly body: SentPing }> = [];
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.body._tag === "Uint8Array") {
          const body = yield* decodeSentPing(new TextDecoder().decode(request.body.body)).pipe(
            Effect.orDie,
          );
          sent.push({ url: request.url, body });
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(null, { status: options.status ?? 204 }),
        );
      }),
    );

    const serverConfigLayer =
      options.mode === "desktop"
        ? Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (current) => ({ ...current, mode: "desktop" })),
          ).pipe(Layer.provide(ServerConfig.ServerConfig.layerTest(process.cwd(), baseDir)))
        : ServerConfig.ServerConfig.layerTest(process.cwd(), baseDir);

    const baseLayer = Layer.mergeAll(
      Layer.succeed(HostProcess.Platform, "darwin"),
      Layer.succeed(HostProcess.Architecture, "arm64"),
      Layer.succeed(HttpClient.HttpClient, client),
      ManagedPolicy.layerTest(options.policy),
      options.hostEnv === undefined
        ? Layer.empty
        : Layer.succeed(HostProcess.Environment, options.hostEnv),
    );

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        T3CODE_TELEMETRY_ENABLED: true,
        ...options.config,
      }),
    );

    const analyticsLayer = AnalyticsService.layer.pipe(
      Layer.provideMerge(serverConfigLayer),
      Layer.provide(configLayer),
      Layer.provide(baseLayer),
    );

    const fullLayer = InstallPing.layer.pipe(
      Layer.provideMerge(analyticsLayer),
      Layer.provide(configLayer),
      Layer.provide(baseLayer),
    );

    const result = yield* Effect.gen(function* () {
      const ping = yield* InstallPing.InstallPing;
      const analytics = yield* AnalyticsService.AnalyticsService;
      const config = yield* ServerConfig.ServerConfig;
      return yield* use({ ping, analytics, config });
    }).pipe(Effect.provide(fullLayer));

    return { result, sent };
  });

const tempBaseDir = Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
  fileSystem.makeTempDirectoryScoped({ prefix: "cue-install-ping-" }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("InstallPing", (it) => {
  it.effect("does not ping on dev builds unless T3CODE_PING_URL is explicitly set", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempBaseDir;
      const { result, sent } = yield* runServer(baseDir, ({ ping }) => ping.pingNow);
      assert.isFalse(result);
      assert.deepEqual(sent, []);
    }),
  );

  it.effect("pings on packaged builds at startup and again after 24 hours", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempBaseDir;
      const received = yield* Queue.unbounded<{ readonly url: string; readonly body: SentPing }>();
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.body._tag === "Uint8Array") {
            const body = yield* decodeSentPing(new TextDecoder().decode(request.body.body)).pipe(
              Effect.orDie,
            );
            yield* Queue.offer(received, { url: request.url, body });
          }
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }),
      );

      const desktopConfigLayer = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (current) => ({ ...current, mode: "desktop" })),
      ).pipe(Layer.provide(ServerConfig.ServerConfig.layerTest(process.cwd(), baseDir)));

      // Stub AnalyticsService here so its 1s flush fiber does not spin 86,400 ticks under TestClock.
      const stubAnalytics = Layer.succeed(AnalyticsService.AnalyticsService, {
        ...makeTestAnalytics(),
        enabled: true,
        preference: Effect.succeed({ enabled: true, lockedBy: null }),
        setUserEnabled: (enabled) => Effect.succeed({ enabled, lockedBy: null }),
        sessionId: undefined,
        setInternalDevice: (enabled) => Effect.succeed(enabled),
      });

      const layer = InstallPing.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            desktopConfigLayer,
            stubAnalytics,
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            Layer.succeed(HostProcess.Environment, {}),
            Layer.succeed(HttpClient.HttpClient, client),
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ T3CODE_DESKTOP_BUILD_KIND: "stable" }),
            ),
          ),
        ),
      );

      const [first, second] = yield* Effect.gen(function* () {
        yield* InstallPing.InstallPing;
        const p1 = yield* Queue.take(received);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.hours(24));
        const p2 = yield* Queue.take(received);
        return [p1, p2] as const;
      }).pipe(Effect.provide(layer));

      assert.equal(first.url, InstallPing.DEFAULT_INSTALL_PING_URL);
      assert.isTrue(isTelemetryIdHash(first.body.installId));
      assert.equal(first.body.installId, second.body.installId);
      assert.equal(first.body.os, "macOS");
      assert.equal(first.body.arch, "arm64");
      assert.equal(first.body.mode, "desktop");
      assert.equal(first.body.buildKind, "stable");
      assert.isFalse(first.body.internal);
    }),
  );

  it.effect("honors user opt-out without writing an anonymous id file", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempBaseDir;
      const fileSystem = yield* FileSystem.FileSystem;

      // Turn off via environment first so startup never writes the anonymous id.
      const { result, sent } = yield* runServer(
        baseDir,
        ({ ping, config }) =>
          Effect.gen(function* () {
            const ok = yield* ping.pingNow;
            const hasAnonymousId = yield* fileSystem.exists(config.anonymousIdPath);
            return { ok, hasAnonymousId };
          }),
        {
          config: {
            T3CODE_PING_URL: "http://ping.test/ping",
            T3CODE_TELEMETRY_ENABLED: false,
          },
        },
      );
      assert.isFalse(result.ok);
      assert.isFalse(result.hasAnonymousId);
      assert.deepEqual(sent, []);

      // Turning off the Settings switch stops subsequent pings.
      const toggled = yield* runServer(
        baseDir,
        ({ ping, analytics }) =>
          Effect.gen(function* () {
            yield* analytics.setUserEnabled(false);
            return yield* ping.pingNow;
          }),
        {
          config: { T3CODE_PING_URL: "http://ping.test/ping" },
        },
      );
      assert.isFalse(toggled.result);
    }),
  );

  it.effect("honors managed policy, DO_NOT_TRACK, and T3CODE_PING_URL=off", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempBaseDir;
      const byPolicy = yield* runServer(baseDir, ({ ping }) => ping.pingNow, {
        config: { T3CODE_PING_URL: "http://ping.test/ping" },
        policy: POLICY_OFF,
      });
      assert.isFalse(byPolicy.result);
      assert.deepEqual(byPolicy.sent, []);

      const byDnt = yield* runServer(baseDir, ({ ping }) => ping.pingNow, {
        config: { T3CODE_PING_URL: "http://ping.test/ping" },
        hostEnv: { DO_NOT_TRACK: "1" },
      });
      assert.isFalse(byDnt.result);
      assert.deepEqual(byDnt.sent, []);

      const byOff = yield* runServer(baseDir, ({ ping }) => ping.pingNow, {
        mode: "desktop",
        config: { T3CODE_DESKTOP_BUILD_KIND: "stable", T3CODE_PING_URL: "off" },
      });
      assert.isFalse(byOff.result);
      assert.deepEqual(byOff.sent, []);
    }),
  );

  it.effect("tags internal devices and swallows endpoint errors", () =>
    Effect.gen(function* () {
      const baseDir = yield* tempBaseDir;
      const internalRun = yield* runServer(
        baseDir,
        ({ ping, analytics }) =>
          Effect.gen(function* () {
            yield* analytics.setInternalDevice(true);
            return yield* ping.pingNow;
          }),
        {
          config: { T3CODE_PING_URL: "http://ping.test/ping" },
        },
      );
      assert.isTrue(internalRun.result);
      assert.isTrue(internalRun.sent.at(-1)?.body.internal);

      const failedRun = yield* runServer(baseDir, ({ ping }) => ping.pingNow, {
        config: { T3CODE_PING_URL: "http://ping.test/ping" },
        status: 503,
      });
      assert.isFalse(failedRun.result);
    }),
  );
});
