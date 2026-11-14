import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as OtlpResource from "effect/observability/OtlpResource";

import * as OtelEnvironment from "./otelEnvironment.ts";

const load = (env: Record<string, string>) =>
  OtelEnvironment.load.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const SPEC_OFF =
  "OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it; set T2CODE_OTEL_SDK_DISABLED=false to export anyway";
const T2_OFF =
  "T2CODE_OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it";
const specIgnored = (value: string) =>
  `OTEL_SDK_DISABLED=${value} was read as false; the OpenTelemetry specification recognizes only the string true, so use OTEL_SDK_DISABLED=true or T2CODE_OTEL_SDK_DISABLED to say it any other way`;

describe("OtelEnvironment", () => {
  it.effect.each([
    { name: "nothing set", env: {}, disabled: false, warnings: [] },
    { name: "spec true", env: { OTEL_SDK_DISABLED: "true" }, disabled: true, warnings: [SPEC_OFF] },
    {
      name: "spec 1",
      env: { OTEL_SDK_DISABLED: "1" },
      disabled: false,
      warnings: [specIgnored("1")],
    },
    { name: "t2 1", env: { T2CODE_OTEL_SDK_DISABLED: "1" }, disabled: true, warnings: [T2_OFF] },
    {
      name: "t2 false overrides spec true",
      env: { T2CODE_OTEL_SDK_DISABLED: "false", OTEL_SDK_DISABLED: "true" },
      disabled: false,
      warnings: [],
    },
    {
      name: "unreadable t2 warns and falls through",
      env: { T2CODE_OTEL_SDK_DISABLED: "maybe", OTEL_SDK_DISABLED: "true" },
      disabled: true,
      warnings: ["T2CODE_OTEL_SDK_DISABLED=maybe is not a yes or a no and was ignored", SPEC_OFF],
    },
  ])("$name", ({ env, disabled, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.strictEqual(resolved.disabled, disabled);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  it.effect.each([
    {
      name: "a percent-encoded list",
      env: { OTEL_RESOURCE_ATTRIBUTES: "team=core,message=hello%20world" },
      resourceAttributes: { team: "core", message: "hello world" },
      warnings: [],
    },
    {
      name: "trims whitespace around keys and values without touching encoded spaces",
      env: {
        OTEL_RESOURCE_ATTRIBUTES: "team=core, host.name = build-7 ,message=%20kept%20",
      },
      resourceAttributes: { team: "core", "host.name": "build-7", message: " kept " },
      warnings: [],
    },
  ])("resource attributes: $name", ({ env, resourceAttributes, warnings }) =>
    Effect.gen(function* () {
      const resolved = yield* load(env);
      assert.deepStrictEqual(resolved.resourceAttributes, resourceAttributes);
      assert.deepStrictEqual(resolved.warnings, warnings);
    }),
  );

  describe("endpoints", () => {
    const urlOf = (signal: OtelEnvironment.OtelSignal) =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ url }) => url,
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "generic endpoint appends each signal's path, keeping the query",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base?api_key=secret" },
        traces: "https://collector:4318/base/v1/traces?api_key=secret",
        metrics: "https://collector:4318/base/v1/metrics?api_key=secret",
        logs: "https://collector:4318/base/v1/logs?api_key=secret",
        warnings: [],
      },
      {
        name: "a per-signal endpoint is used verbatim",
        env: { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/custom" },
        traces: "https://tempo:4318/custom",
        metrics: "Unset",
        logs: "Unset",
        warnings: [],
      },
      {
        name: "a per-signal endpoint beats the generic one",
        env: {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/custom",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "https://tempo:4318/custom",
        metrics: "https://collector:4318/base/v1/metrics",
        logs: "https://collector:4318/base/v1/logs",
        warnings: [],
      },
      {
        name: "a blank per-signal endpoint falls through to the generic one",
        env: {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "  ",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "https://collector:4318/base/v1/traces",
        metrics: "https://collector:4318/base/v1/metrics",
        logs: "https://collector:4318/base/v1/logs",
        warnings: [],
      },
      {
        name: "an invalid per-signal endpoint warns and does not fall through",
        env: {
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "not-a-url",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "Off",
        metrics: "https://collector:4318/base/v1/metrics",
        logs: "https://collector:4318/base/v1/logs",
        warnings: [
          "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is not an http or https URL, so the signals it configures are not exported",
        ],
      },
      {
        name: "an invalid generic endpoint warns without leaking its query",
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: "not-a-url?api_key=secret" },
        traces: "Off",
        metrics: "Off",
        logs: "Off",
        warnings: [
          "OTEL_EXPORTER_OTLP_ENDPOINT is not an http or https URL, so the signals it configures are not exported",
        ],
      },
      {
        name: "the kill switch wins outright over a valid endpoint",
        env: {
          T2CODE_OTEL_SDK_DISABLED: "true",
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318/base",
        },
        traces: "Unset",
        metrics: "Unset",
        logs: "Unset",
        warnings: [T2_OFF],
      },
      {
        name: "an exporter of none turns off only its signal",
        env: {
          OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318",
          OTEL_LOGS_EXPORTER: "none",
        },
        traces: "https://collector:4318/v1/traces",
        metrics: "https://collector:4318/v1/metrics",
        logs: "Off",
        warnings: [],
      },
    ])("$name", ({ env, traces, metrics, logs, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.strictEqual(urlOf(resolved.traces), traces);
        assert.strictEqual(urlOf(resolved.metrics), metrics);
        assert.strictEqual(urlOf(resolved.logs), logs);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );

    const ENDPOINT = { OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318" };
    const exportOf = (signal: OtelEnvironment.OtelSignal): unknown =>
      OtelEnvironment.OtelSignal.$match(signal, {
        Export: ({ protocol, headers }) => ({ protocol, headers }),
        Off: () => "Off",
        Unset: () => "Unset",
      });
    it.effect.each([
      {
        name: "a per-signal protocol and headers beat the generic ones",
        env: {
          ...ENDPOINT,
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_HEADERS: "api-key=shared",
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
          OTEL_EXPORTER_OTLP_TRACES_HEADERS: "api-key=traces%20only",
        },
        traces: { protocol: "http/protobuf", headers: { "api-key": "traces only" } },
        logs: { protocol: "http/json", headers: { "api-key": "shared" } },
        warnings: [],
      },
      {
        name: "an unsupported protocol turns off the signals it configures",
        env: { ...ENDPOINT, OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "grpc" },
        traces: { protocol: "http/protobuf", headers: undefined },
        logs: "Off",
        warnings: [
          "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL is not http/protobuf or http/json, so the signals it configures are not exported",
        ],
      },
      {
        name: "undecodable headers turn off every signal once, without leaking them",
        env: { ...ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: "api-key=%zz" },
        traces: "Off",
        logs: "Off",
        warnings: [
          "OTEL_EXPORTER_OTLP_HEADERS is not a list of key=value pairs with percent-encoded values, so the signals it configures are not exported",
        ],
      },
    ])("$name", ({ env, traces, logs, warnings }) =>
      Effect.gen(function* () {
        const resolved = yield* load(env);
        assert.deepStrictEqual(exportOf(resolved.traces), traces);
        assert.deepStrictEqual(exportOf(resolved.logs), logs);
        assert.deepStrictEqual(resolved.warnings, warnings);
      }),
    );
  });

  it.effect("names the variable each signal's endpoint came from", () =>
    Effect.gen(function* () {
      const otel = yield* load({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector:4318",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo:4318/v1/traces",
      });
      const variableOf = (signal: OtelEnvironment.OtelSignal) =>
        OtelEnvironment.OtelSignal.$match(signal, {
          Export: ({ variable }) => variable,
          Off: () => undefined,
          Unset: () => undefined,
        });
      assert.strictEqual(variableOf(otel.traces), "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
      assert.strictEqual(variableOf(otel.metrics), "OTEL_EXPORTER_OTLP_ENDPOINT");
      assert.strictEqual(variableOf(otel.logs), "OTEL_EXPORTER_OTLP_ENDPOINT");
    }),
  );

  describe("resolveSignalEndpoint", () => {
    const t2Export = {
      protocol: "http/json",
      headers: { "x-key": "t2" },
      exportIntervalMs: 5_000,
    } as const;
    const withLogs = (logs: OtelEnvironment.OtelSignal, disabled = false) => ({
      ...OtelEnvironment.none,
      disabled,
      logs,
    });
    const otelExport = OtelEnvironment.OtelSignal.Export({
      url: "http://otel:4318/v1/logs",
      variable: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
      protocol: "http/protobuf",
      headers: { "x-key": "otel" },
    });
    it.each([
      {
        name: "T2CODE_OTLP_*_URL wins over an OTEL endpoint",
        otel: withLogs(otelExport),
        t2Url: "http://t2:4318/v1/logs",
        expected: {
          url: "http://t2:4318/v1/logs",
          export: t2Export,
          source: "environment" as const,
          variable: "T2CODE_OTLP_LOGS_URL",
        },
      },
      {
        name: "T2CODE_OTLP_*_URL wins over a signal the OTEL variables turned off",
        otel: withLogs(OtelEnvironment.OtelSignal.Off()),
        t2Url: "http://t2:4318/v1/logs",
        expected: {
          url: "http://t2:4318/v1/logs",
          export: t2Export,
          source: "environment" as const,
          variable: "T2CODE_OTLP_LOGS_URL",
        },
      },
      {
        name: "an OTEL endpoint brings its headers and protocol over the fallback",
        otel: withLogs(otelExport),
        t2Url: " ",
        expected: {
          url: "http://otel:4318/v1/logs",
          export: {
            protocol: "http/protobuf" as const,
            headers: { "x-key": "otel" },
            exportIntervalMs: 5_000,
          },
          source: "environment" as const,
          variable: "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
        },
      },
      {
        name: "a signal the OTEL variables turned off does not fall through",
        otel: withLogs(OtelEnvironment.OtelSignal.Off()),
        t2Url: undefined,
        expected: undefined,
      },
      {
        name: "an unset signal takes the first non-blank fallback",
        otel: withLogs(OtelEnvironment.OtelSignal.Unset()),
        t2Url: undefined,
        expected: {
          url: "http://settings:4318/v1/logs",
          export: t2Export,
          source: "settings" as const,
        },
      },
      {
        name: "a desktop bootstrap URL that differs from the setting wins as the desktop's own",
        otel: withLogs(OtelEnvironment.OtelSignal.Unset()),
        t2Url: undefined,
        bootstrapUrl: "http://desktop:4318/v1/logs",
        expected: {
          url: "http://desktop:4318/v1/logs",
          export: t2Export,
          source: "bootstrap" as const,
        },
      },
      {
        name: "a desktop bootstrap URL that forwards the setting counts as the setting",
        otel: withLogs(OtelEnvironment.OtelSignal.Unset()),
        t2Url: undefined,
        bootstrapUrl: " http://settings:4318/v1/logs ",
        expected: {
          url: "http://settings:4318/v1/logs",
          export: t2Export,
          source: "settings" as const,
        },
      },
    ])("$name", ({ otel, t2Url, bootstrapUrl = "", expected }) => {
      assert.deepStrictEqual(
        OtelEnvironment.resolveSignalEndpoint(
          otel,
          "logs",
          { url: t2Url, export: t2Export },
          { bootstrapUrl, settingsUrl: "http://settings:4318/v1/logs" },
        ),
        expected,
      );
    });
  });

  it.effect("an exporter of none keeps the Settings endpoint from re-enabling its signal", () =>
    Effect.gen(function* () {
      const otel = yield* load({ OTEL_LOGS_EXPORTER: "none" });
      const t2 = {
        url: undefined,
        export: { protocol: "http/json", headers: undefined, exportIntervalMs: 10_000 },
      } as const;
      assert.strictEqual(
        OtelEnvironment.resolveSignalEndpoint(otel, "logs", t2, {
          bootstrapUrl: undefined,
          settingsUrl: "http://settings:4318/v1/logs",
        }),
        undefined,
      );
      assert.strictEqual(
        OtelEnvironment.resolveSignalEndpoint(otel, "traces", t2, {
          bootstrapUrl: undefined,
          settingsUrl: "http://settings:4318/v1/traces",
        })?.url,
        "http://settings:4318/v1/traces",
      );
    }),
  );

  describe("layerResourceAttributes", () => {
    it.effect.each([
      { name: "a list that does not decode", raw: "team=%zz", attributes: [] },
      { name: "encoded separators", raw: "a%2Cb=x%3Dy", attributes: ["a,b"] },
    ])("lets the exporters' own read succeed with $name", ({ raw, attributes }) =>
      Effect.gen(function* () {
        const layerEnv = ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { OTEL_RESOURCE_ATTRIBUTES: raw } }),
        );
        const otel = yield* OtelEnvironment.load.pipe(Effect.provide(layerEnv));
        const resource = yield* OtlpResource.fromConfig({ serviceName: "t2" }).pipe(
          Effect.provide(
            Layer.provide(
              OtelEnvironment.layerResourceAttributes(otel.resourceAttributes),
              layerEnv,
            ),
          ),
        );
        assert.deepStrictEqual(
          resource.attributes
            .map((attribute) => attribute.key)
            .filter((key) => !key.startsWith("telemetry.sdk.")),
          [...attributes, "service.name"],
        );
      }),
    );
  });
});

describe("isCiEnvironment", () => {
  it("treats a set CI variable as CI, except empty, false, and 0", () => {
    assert.isFalse(OtelEnvironment.isCiEnvironment({}));
    assert.isTrue(OtelEnvironment.isCiEnvironment({ CI: "1" }));
    assert.isTrue(OtelEnvironment.isCiEnvironment({ TF_BUILD: "True" }));
    assert.isTrue(OtelEnvironment.isCiEnvironment({ BITBUCKET_BUILD_NUMBER: "42" }));
    for (const value of ["", " ", "false", "FALSE", "0"]) {
      assert.isFalse(OtelEnvironment.isCiEnvironment({ CI: value }), `CI=${value}`);
    }
    assert.isTrue(OtelEnvironment.isCiEnvironment({ CI: "false", GITLAB_CI: "true" }));
  });
});

describe("isRelayTracingEnabled", () => {
  it("turns off for DO_NOT_TRACK, even when T3 telemetry is on", () => {
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "1" }));
    assert.isFalse(
      OtelEnvironment.isRelayTracingEnabled({
        DO_NOT_TRACK: "true",
        T2CODE_TELEMETRY_ENABLED: "1",
      }),
    );
    assert.isTrue(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "0" }));
    assert.isTrue(OtelEnvironment.isRelayTracingEnabled({ DO_NOT_TRACK: "" }));
  });

  it("defaults on and respects the T2CODE SDK override of the standard kill switch", () => {
    assert.isTrue(OtelEnvironment.isRelayTracingEnabled({}));
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ OTEL_SDK_DISABLED: "true" }));
    assert.isTrue(
      OtelEnvironment.isRelayTracingEnabled({
        OTEL_SDK_DISABLED: "true",
        T2CODE_OTEL_SDK_DISABLED: "false",
      }),
    );
    assert.isFalse(
      OtelEnvironment.isRelayTracingEnabled({
        OTEL_SDK_DISABLED: "false",
        T2CODE_OTEL_SDK_DISABLED: "true",
      }),
    );
  });

  it("is off on a CI runner unless T2CODE_TELEMETRY_ENABLED turns it on", () => {
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ CI: "true" }));
    assert.isFalse(OtelEnvironment.isRelayTracingEnabled({ JENKINS_URL: "https://ci.example" }));
    assert.isTrue(
      OtelEnvironment.isRelayTracingEnabled({ CI: "true", T2CODE_TELEMETRY_ENABLED: "true" }),
    );
    assert.isFalse(
      OtelEnvironment.isRelayTracingEnabled({ CI: "true", T2CODE_TELEMETRY_ENABLED: "false" }),
    );
  });

  it.effect("product opt-out beats SDK enable without disabling user-configured tracing", () =>
    Effect.gen(function* () {
      const env = {
        T2CODE_TELEMETRY_ENABLED: "false",
        T2CODE_OTEL_SDK_DISABLED: "false",
        OTEL_SDK_DISABLED: "true",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://user.example.test/v1/traces",
      };
      assert.isFalse(OtelEnvironment.isRelayTracingEnabled(env));

      const otel = yield* load(env);
      assert.isFalse(otel.disabled);
      assert.deepStrictEqual(
        otel.traces,
        OtelEnvironment.OtelSignal.Export({
          url: env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
          variable: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
          protocol: "http/protobuf",
          headers: undefined,
        }),
      );
    }),
  );
});

describe("resolveTelemetryStatus", () => {
  const tierOf = (
    env: Record<string, string>,
    configuredTier?: "off" | "minimal" | "full",
    deniedByPolicy?: string,
  ) => {
    const status = OtelEnvironment.resolveTelemetryStatus({ env, configuredTier, deniedByPolicy });
    return [status.effectiveTier, status.lockDetail ?? null] as const;
  };

  it("uses the saved choice, with Minimal as the default", () => {
    assert.deepStrictEqual(tierOf({}), ["minimal", null]);
    assert.deepStrictEqual(tierOf({}, "full"), ["full", null]);
    assert.deepStrictEqual(tierOf({}, "off"), ["off", null]);
  });

  it("lets an opt-out win over every opt-in", () => {
    assert.deepStrictEqual(tierOf({ T3CODE_TELEMETRY_TIER: "full" }, "full", "Acme"), [
      "off",
      "Acme",
    ]);
    assert.deepStrictEqual(tierOf({ DO_NOT_TRACK: "1", T3CODE_TELEMETRY_TIER: "full" }), [
      "off",
      "DO_NOT_TRACK",
    ]);
    assert.deepStrictEqual(
      tierOf({ T3CODE_TELEMETRY_ENABLED: "false", T3CODE_TELEMETRY_TIER: "full" }),
      ["off", "T3CODE_TELEMETRY_ENABLED"],
    );
    assert.deepStrictEqual(tierOf({ CI: "true" }, "full"), ["off", "CI"]);
  });

  it("locks to the environment's tier, and reads an unknown tier as off", () => {
    assert.deepStrictEqual(tierOf({ T3CODE_TELEMETRY_TIER: "Full" }, "off"), [
      "full",
      "T3CODE_TELEMETRY_TIER",
    ]);
    assert.deepStrictEqual(tierOf({ T3CODE_TELEMETRY_TIER: "everything" }, "full"), [
      "off",
      "T3CODE_TELEMETRY_TIER",
    ]);
    // `T3CODE_TELEMETRY_ENABLED=true` turns telemetry on at the saved tier, never above it.
    assert.deepStrictEqual(tierOf({ CI: "true", T3CODE_TELEMETRY_ENABLED: "true" }, "off"), [
      "minimal",
      "T3CODE_TELEMETRY_ENABLED",
    ]);
    assert.deepStrictEqual(tierOf({ T3CODE_TELEMETRY_ENABLED: "true" }, "full"), [
      "full",
      "T3CODE_TELEMETRY_ENABLED",
    ]);
  });
});
