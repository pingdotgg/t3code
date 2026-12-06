import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import { providerProcessEnvironment } from "@t3tools/provider-core/server/providerTelemetry";
import { totalTokens } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { it } from "@effect/vitest";
import { describe, expect, vi } from "vite-plus/test";
import { MuseSettings } from "../settings.ts";
import * as MuseSdk from "./sdk.ts";
import * as MuseUsageHome from "./MuseUsageHome.ts";
import { museUsageFormat, museUsageReader } from "./usage.ts";

vi.mock("./sdk.ts", { spy: true });

const entry = () => ({
  schema_version: 1,
  record_type: "event",
  payload_type: "runtime.session",
  payload_schema_version: 1,
  id: "envelope-1",
  recorded_at: 1_785_578_400_123_456,
  stream: { kind: "session", id: "session-1" },
  payload: {
    source_run_record_id: "inference-1",
    event: {
      kind: "model_completed",
      model: "muse-wonder-full-1.0",
      usage: {
        input_tokens: 100,
        cached_tokens: 60,
        cache_read_tokens: 60,
        cache_write_tokens: 10,
        output_tokens: 20,
        reasoning_tokens: 8,
      },
    },
  },
});
const decodeSettings = Schema.decodeSync(MuseSettings);
const parse = (value: unknown) => museUsageFormat.parseLine(JSON.stringify(value), undefined);

it("normalizes inclusive cache and reasoning counters without doubling the subsets", () => {
  const [record] = parse(entry());
  expect(record).toMatchObject({
    provider: "muse",
    timestampMs: Date.parse("2026-08-01T10:00:00.123Z"),
    sessionId: "session-1",
    model: "muse-wonder-full-1.0",
    reportedCostUsd: null,
    totals: {
      uncachedInputTokens: 30,
      cachedInputTokens: 60,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 8,
    },
  });
  expect(totalTokens(record!.totals)).toBe(120);
  const value = entry();
  const { cache_read_tokens: _read, ...usage } = value.payload.event.usage;
  expect(
    parse({ ...value, payload: { ...value.payload, event: { ...value.payload.event, usage } } }),
  ).toEqual([record]);
});

it("keeps individual inference identity across copied parent/child envelopes", () => {
  const original = entry();
  const [first] = parse(original);
  const [copy] = parse({ ...original, id: "copy", stream: { kind: "session", id: "child" } });
  expect(copy?.dedupeKey).toBe(first?.dedupeKey);
  const next = entry();
  next.payload.source_run_record_id = "inference-2";
  expect(parse(next)[0]?.dedupeKey).not.toBe(first?.dedupeKey);
  const { source_run_record_id: _source, ...payload } = original.payload;
  const fallback = parse({ ...original, payload });
  expect(fallback[0]?.dedupeKey).toBe(JSON.stringify(["muse", original.id]));
});

const AWAIT_REFRESH = { awaitRefresh: true };
const onPath = Effect.provideService(SpawnExecutableResolution, (command: string) => command);

describe("Muse history discovery", () => {
  it.effect.each([undefined])(
    "uses the initialized home with XDG_DATA_HOME=%s and closes without starting a session",
    (xdg) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const close = vi.fn(async () => {});
        using create = vi.spyOn(MuseSdk, "createMuseSdkHostEffect").mockReturnValue(
          Effect.succeed({
            initializeResult: { grantedCapabilities: [], museHome: "/native/configured-home" },
            close,
          } as unknown as MuseSdk.MuseSdkHost),
        );
        if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
        const directories = yield* museUsageReader.directories(
          {
            instanceId: ProviderInstanceId.make("muse-other"),
            configured: true,
            config: decodeSettings({ binaryPath: "~/bin/custom-muse" }),
            environment: { XDG_DATA_HOME: xdg, MUSE_NO_AUTO_UPDATE: "0" },
          },
          AWAIT_REFRESH,
        );
        expect(directories).toEqual([
          { dir: path.join("/native/configured-home", "sessions"), fileName: "session.jsonl" },
        ]);
        expect(create).toHaveBeenCalledWith({
          binaryPath: path.join("/test-home", "bin/custom-muse"),
          environment: providerProcessEnvironment(
            {
              PATH: "/host/bin",
              XDG_DATA_HOME: xdg ?? "/host/data",
              MUSE_NO_AUTO_UPDATE: "1",
              MISE_OFFLINE: "1",
            },
            yield* HostProcess.Platform,
          ),
          readOnly: true,
          startupTimeoutMs: 5_000,
        });
        expect(close).toHaveBeenCalledOnce();
      }).pipe(
        Effect.provide([NodeServices.layer, MuseUsageHome.layer]),
        onPath,
        Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
        Effect.provideService(HostProcess.Environment, {
          PATH: "/host/bin",
          XDG_DATA_HOME: "/host/data",
        }),
      ),
  );

  it.effect("reports no history without starting Muse when its CLI is not installed", () =>
    Effect.gen(function* () {
      using create = vi.spyOn(MuseSdk, "createMuseSdkHostEffect");
      if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const directories = yield* museUsageReader.directories(
        {
          instanceId: ProviderInstanceId.make("muse"),
          configured: false,
          config: undefined,
          environment: {},
        },
        { awaitRefresh: false },
      );
      expect(directories).toEqual([]);
      expect(create).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide([NodeServices.layer, MuseUsageHome.layer]),
      Effect.provideService(SpawnExecutableResolution, async () => undefined),
    ),
  );

  it.effect(
    "reuses discovery across accounts, date scans, and equivalent effective environments",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const close = vi.fn(async () => {});
        using create = vi.spyOn(MuseSdk, "createMuseSdkHostEffect").mockReturnValue(
          Effect.succeed({
            initializeResult: { museHome: "/native/home" },
            close,
          } as unknown as MuseSdk.MuseSdkHost),
        );
        if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
        const instance = {
          instanceId: ProviderInstanceId.make("disabled-muse"),
          configured: true,
          config: decodeSettings({ binaryPath: "~/bin/muse", enabled: false }),
          environment: { PATH: "/bin", XDG_DATA_HOME: "/data" },
        };
        const first = yield* museUsageReader.directories(instance, AWAIT_REFRESH);
        const second = yield* museUsageReader.directories(
          {
            ...instance,
            instanceId: ProviderInstanceId.make("another-account"),
            config: decodeSettings({
              binaryPath: path.join("/test-home", "bin/muse"),
              enabled: true,
            }),
            environment: {
              XDG_DATA_HOME: "/data",
              PATH: "/bin",
              UNUSED: undefined,
              META_API_KEY: "ignored",
            },
          },
          AWAIT_REFRESH,
        );
        expect(second).toEqual(first);
        expect(first).toEqual([
          { dir: path.join("/native/home", "sessions"), fileName: "session.jsonl" },
        ]);
        expect(create).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
      }).pipe(
        Effect.provide([NodeServices.layer, MuseUsageHome.layer]),
        onPath,
        Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
        Effect.provideService(HostProcess.Environment, {}),
      ),
  );

  it.effect("persists the discovered Muse home across restarts without respawning the CLI", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "muse-home-state-" });
      const museHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "muse-home-data-" });
      const hostLayer = Layer.succeed(ProviderHost, {
        paths: { baseDir: stateDir, stateDir },
      } as unknown as ProviderHost["Service"]);

      using create = vi.spyOn(MuseSdk, "createMuseSdkHostEffect").mockReturnValue(
        Effect.succeed({
          initializeResult: { museHome },
          close: async () => {},
        } as unknown as MuseSdk.MuseSdkHost),
      );
      if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const instance = {
        instanceId: ProviderInstanceId.make("muse"),
        configured: false,
        config: undefined,
        environment: {},
      };

      const first = yield* museUsageReader
        .directories(instance, AWAIT_REFRESH)
        .pipe(Effect.provide(Layer.fresh(MuseUsageHome.layer).pipe(Layer.provide(hostLayer))));
      expect(first).toEqual([{ dir: path.join(museHome, "sessions"), fileName: "session.jsonl" }]);
      expect(create).toHaveBeenCalledTimes(1);

      // Fresh MuseUsageHome instance loads from stateDir without spawning the Muse CLI.
      const second = yield* museUsageReader
        .directories(instance, { awaitRefresh: false })
        .pipe(Effect.provide(Layer.fresh(MuseUsageHome.layer).pipe(Layer.provide(hostLayer))));
      expect(second).toEqual([{ dir: path.join(museHome, "sessions"), fileName: "session.jsonl" }]);
      expect(create).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]), onPath),
  );
});
