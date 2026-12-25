import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import type { OtlpEndpointSource, ServerTelemetryStatus } from "@t2code/contracts/server";
import {
  DEFAULT_TELEMETRY_TIER,
  isTelemetryTier,
  type TelemetryTier,
} from "@t2code/contracts/settings";

import { OtlpHeadersFromString, OtlpProtocol, type SignalExport } from "./observability.ts";

type OtlpSignalName = "TRACES" | "METRICS" | "LOGS";

export type OtelSignal = Data.TaggedEnum<{
  Unset: {};
  Off: {};
  Export: {
    readonly url: string;
    readonly variable: string;
    readonly protocol: OtlpProtocol;
    readonly headers: Readonly<Record<string, string>> | undefined;
  };
}>;
export const OtelSignal = Data.taggedEnum<OtelSignal>();

export interface OtelEnvironment {
  readonly disabled: boolean;
  readonly warnings: ReadonlyArray<string>;
  readonly resourceAttributes: Readonly<Record<string, string>>;
  readonly traces: OtelSignal;
  readonly metrics: OtelSignal;
  readonly logs: OtelSignal;
}

const blankAsUnset = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

interface Flag {
  readonly value: boolean | undefined;
  readonly warning?: string;
}

const TrimmedLowercase = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.trim().pipe(
      SchemaTransformation.composeTransformation(SchemaTransformation.toLowerCase()),
    ),
  ),
);

const flag = (
  name: string,
  truthy: ReadonlyArray<string>,
  falsy: ReadonlyArray<string>,
  invalid: (value: string) => string,
) =>
  Config.schema(
    TrimmedLowercase.pipe(Schema.decodeTo(Schema.Literals([...truthy, ...falsy]))),
    name,
  ).pipe(
    Config.map((value): Flag => ({ value: truthy.includes(value) })),
    Config.orElse(() =>
      Config.String(name).pipe(
        Config.map((raw): Flag => {
          const value = raw.trim();
          return value === ""
            ? { value: undefined }
            : { value: undefined, warning: invalid(value) };
        }),
      ),
    ),
    Config.withDefault<Flag>({ value: undefined }),
  );

// `Config.Boolean`'s literals, which effect does not export on their own.
const T2CODE_TRUE = ["true", "yes", "on", "1", "y"];
const T2CODE_FALSE = ["false", "no", "off", "0", "n"];

const RESOURCE_ATTRIBUTES = "OTEL_RESOURCE_ATTRIBUTES";

interface ResourceAttributes {
  readonly value: Readonly<Record<string, string>>;
  readonly warning?: string;
}

const resourceAttributes = Config.Record(
  Schema.StringFromUriComponent,
  Schema.StringFromUriComponent,
  RESOURCE_ATTRIBUTES,
  { trim: true },
).pipe(
  Config.map((value): ResourceAttributes => ({ value })),
  Config.orElse(() =>
    Config.String(RESOURCE_ATTRIBUTES).pipe(
      // The value is left out because attributes can carry credentials.
      Config.map((): ResourceAttributes => ({
        value: {},
        warning: `${RESOURCE_ATTRIBUTES} is not a list of percent-encoded key=value pairs and was ignored`,
      })),
    ),
  ),
  Config.withDefault<ResourceAttributes>({ value: {} }),
);

interface Setting<A> {
  readonly value: A | undefined;
  readonly warning?: string;
}

const readOrWarn = <A>(
  name: string,
  parse: (raw: string) => Option.Option<A>,
  warning: string,
): Config.Config<Setting<A>> =>
  Config.String(name).pipe(
    Config.option,
    Config.map((option): Setting<A> => {
      const raw = blankAsUnset(Option.getOrUndefined(option));
      if (raw === undefined) {
        return { value: undefined };
      }
      return Option.match(parse(raw), {
        onNone: () => ({ value: undefined, warning }),
        onSome: (value) => ({ value }),
      });
    }),
  );

const parseHttpUrl = (raw: string) =>
  Option.liftThrowable((value: string) => new URL(value))(raw).pipe(
    Option.filter((url) => url.protocol === "http:" || url.protocol === "https:"),
  );

const NOT_EXPORTED = "so the signals it configures are not exported";

const endpoint = (name: string) =>
  readOrWarn(name, parseHttpUrl, `${name} is not an http or https URL, ${NOT_EXPORTED}`);
const decodeOtlpProtocol = Schema.decodeUnknownOption(OtlpProtocol);

// The specification reads enum values case-insensitively.
const protocol = (name: string) =>
  readOrWarn(
    name,
    (raw) => decodeOtlpProtocol(raw.toLowerCase()),
    `${name} is not http/protobuf or http/json, ${NOT_EXPORTED}`,
  );

const headers = (name: string) =>
  readOrWarn(
    name,
    Schema.decodeUnknownOption(OtlpHeadersFromString),
    `${name} is not a list of key=value pairs with percent-encoded values, ${NOT_EXPORTED}`,
  );

type Exporter = "otlp" | "none";

const EXPORTERS: ReadonlySet<string> = new Set<Exporter>(["otlp", "none"]);

const isExporter = (entry: string): entry is Exporter => EXPORTERS.has(entry);

const exporter = (name: string): Config.Config<Setting<Exporter>> =>
  Config.String(name).pipe(
    Config.option,
    Config.map((option): Setting<Exporter> => {
      const entries = (Option.getOrUndefined(option) ?? "")
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => entry !== "");
      const ignored = [...new Set(entries.filter((entry) => !isExporter(entry)))];
      const known = new Set(entries.filter(isExporter));
      const value = known.has("otlp") ? "otlp" : known.has("none") ? "none" : undefined;
      return ignored.length === 0
        ? { value }
        : {
            value,
            warning: `${name} names ${ignored.join(", ")}, which T2 Code does not export to, so ${ignored.length === 1 ? "it was" : "they were"} ignored`,
          };
    }),
  );

interface Settings {
  readonly endpoint: Setting<URL>;
  readonly protocol: Setting<OtlpProtocol>;
  readonly headers: Setting<Readonly<Record<string, string>>>;
}

const settings = (prefix: string): Config.Config<Settings> =>
  Config.all({
    endpoint: endpoint(`${prefix}ENDPOINT`),
    protocol: protocol(`${prefix}PROTOCOL`),
    headers: headers(`${prefix}HEADERS`),
  });

/** The signal's own variable claims the signal once set, valid or not. */
const isClaimed = (setting: Setting<unknown>) =>
  setting.value !== undefined || setting.warning !== undefined;

const claimed = <A>(own: Setting<A>, generic: Setting<A>) => (isClaimed(own) ? own : generic);

/** Appends the signal's path, keeping the query an intake may take its API key in. */
const withSignalPath = (signal: OtlpSignalName, base: URL) => {
  const url = new URL(base);
  const slash = url.pathname.endsWith("/") ? "" : "/";
  url.pathname += `${slash}v1/${signal.toLowerCase()}`;
  return url;
};

interface ResolvedSignal {
  readonly signal: OtelSignal;
  readonly used: ReadonlyArray<Setting<unknown>>;
}

const signal = (
  name: OtlpSignalName,
  exporter: Setting<Exporter>,
  own: Settings,
  generic: Settings,
): ResolvedSignal => {
  if (exporter.value === "none") {
    return { signal: OtelSignal.Off(), used: [exporter] };
  }
  const resolved = endpointSignal(name, own, generic);
  return { signal: resolved.signal, used: [exporter, ...resolved.used] };
};

const endpointSignal = (name: OtlpSignalName, own: Settings, generic: Settings): ResolvedSignal => {
  const ownEndpoint = isClaimed(own.endpoint);
  const endpoint = ownEndpoint ? own.endpoint : generic.endpoint;
  if (endpoint.value === undefined) {
    const signal = endpoint.warning === undefined ? OtelSignal.Unset() : OtelSignal.Off();
    return { signal, used: [endpoint] };
  }
  const protocol = claimed(own.protocol, generic.protocol);
  const headers = claimed(own.headers, generic.headers);
  const used = [endpoint, protocol, headers];
  if (protocol.warning !== undefined || headers.warning !== undefined) {
    return { signal: OtelSignal.Off(), used };
  }
  const url = ownEndpoint ? endpoint.value : withSignalPath(name, endpoint.value);
  return {
    signal: OtelSignal.Export({
      url: url.toString(),
      variable: ownEndpoint ? `OTEL_EXPORTER_OTLP_${name}_ENDPOINT` : "OTEL_EXPORTER_OTLP_ENDPOINT",
      protocol: protocol.value ?? "http/protobuf",
      headers: headers.value,
    }),
    used,
  };
};

const sdkFlags = {
  t2: flag(
    "T2CODE_OTEL_SDK_DISABLED",
    T2CODE_TRUE,
    T2CODE_FALSE,
    (value) => `T2CODE_OTEL_SDK_DISABLED=${value} is not a yes or a no and was ignored`,
  ),
  // OTEL booleans are true only for case-insensitive true; warn on unrecognized values.
  spec: flag(
    "OTEL_SDK_DISABLED",
    ["true"],
    ["false"],
    (value) =>
      `OTEL_SDK_DISABLED=${value} was read as false; the OpenTelemetry specification recognizes only the string true, so use OTEL_SDK_DISABLED=true or T2CODE_OTEL_SDK_DISABLED to say it any other way`,
  ),
};

export const load: Effect.Effect<OtelEnvironment> = Config.all({
  ...sdkFlags,
  resource: resourceAttributes,
  generic: settings("OTEL_EXPORTER_OTLP_"),
  traces: settings("OTEL_EXPORTER_OTLP_TRACES_"),
  metrics: settings("OTEL_EXPORTER_OTLP_METRICS_"),
  logs: settings("OTEL_EXPORTER_OTLP_LOGS_"),
  exporters: Config.all({
    traces: exporter("OTEL_TRACES_EXPORTER"),
    metrics: exporter("OTEL_METRICS_EXPORTER"),
    logs: exporter("OTEL_LOGS_EXPORTER"),
  }),
}).pipe(
  Effect.map(({ t2, spec, resource, generic, exporters, ...own }) => {
    const disabled = t2.value ?? spec.value ?? false;
    const signals = disabled
      ? undefined
      : {
          traces: signal("TRACES", exporters.traces, own.traces, generic),
          metrics: signal("METRICS", exporters.metrics, own.metrics, generic),
          logs: signal("LOGS", exporters.logs, own.logs, generic),
        };
    const used = new Set(
      signals === undefined ? [] : Object.values(signals).flatMap((resolved) => resolved.used),
    );
    const warnings = [
      t2.warning,
      spec.warning,
      resource.warning,
      ...Array.from(used, (setting) => setting.warning),
    ].filter((warning) => warning !== undefined);
    if (disabled) {
      warnings.push(
        t2.value
          ? "T2CODE_OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it"
          : "OTEL_SDK_DISABLED is set, so no telemetry is exported, whatever configured it; set T2CODE_OTEL_SDK_DISABLED=false to export anyway",
      );
    }
    return {
      disabled,
      warnings,
      resourceAttributes: resource.value,
      traces: signals?.traces.signal ?? OtelSignal.Unset(),
      metrics: signals?.metrics.signal ?? OtelSignal.Unset(),
      logs: signals?.logs.signal ?? OtelSignal.Unset(),
    };
  }),
  Effect.orDie,
);

// Variables CI services set on their runners. `CI=false` or `CI=0` means not CI.
const CI_VARIABLES = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "CIRCLECI",
  "TRAVIS",
  "BUILDKITE",
  "JENKINS_URL",
  "TEAMCITY_VERSION",
  "TF_BUILD",
  "BITBUCKET_BUILD_NUMBER",
  "CODEBUILD_BUILD_ID",
  "DRONE",
  "APPVEYOR",
] as const;

/** CI runs are not installs, so telemetry is off there unless a T2 Code variable says otherwise. */
const isCiEnvironment = (env: Readonly<Record<string, string | undefined>>) =>
  CI_VARIABLES.some((name) => {
    const value = env[name]?.trim().toLowerCase();
    return value !== undefined && value !== "" && value !== "false" && value !== "0";
  });

/**
 * The tier a host runs at and what locks it. Precedence: managed policy, `DO_NOT_TRACK`,
 * `T2CODE_TELEMETRY_ENABLED=false`, `T2CODE_TELEMETRY_TIER`, `T2CODE_TELEMETRY_ENABLED=true`,
 * CI detection, then the saved choice. An opt-out always wins over an opt-in.
 */
export function resolveTelemetryStatus(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The saved choice. Pass `off` when it exists but cannot be read. */
  readonly configuredTier?: TelemetryTier | undefined;
  /** Set when a managed policy denies telemetry; the organization's name, which can be empty. */
  readonly deniedByPolicy?: string | undefined;
}): ServerTelemetryStatus {
  const configuredTier = input.configuredTier ?? DEFAULT_TELEMETRY_TIER;
  const read = (name: string) => input.env[name]?.trim().toLowerCase() ?? "";
  const locked = (
    effectiveTier: TelemetryTier,
    lockDetail: string,
    lockedBy: ServerTelemetryStatus["lockedBy"] = "environment",
  ): ServerTelemetryStatus => ({
    effectiveTier,
    configuredTier,
    lockedBy,
    ...(lockDetail === "" ? {} : { lockDetail }),
  });

  if (input.deniedByPolicy !== undefined) {
    return locked("off", input.deniedByPolicy.trim(), "managed_policy");
  }
  if (T2CODE_TRUE.includes(read("DO_NOT_TRACK"))) return locked("off", "DO_NOT_TRACK");
  const enabled = read("T2CODE_TELEMETRY_ENABLED");
  if (T2CODE_FALSE.includes(enabled)) return locked("off", "T2CODE_TELEMETRY_ENABLED");
  const tier = read("T2CODE_TELEMETRY_TIER");
  // A value we cannot read may be an opt-out, so it never turns telemetry on.
  if (tier !== "") return locked(isTelemetryTier(tier) ? tier : "off", "T2CODE_TELEMETRY_TIER");
  if (T2CODE_TRUE.includes(enabled)) {
    return locked(
      configuredTier === "off" ? "minimal" : configuredTier,
      "T2CODE_TELEMETRY_ENABLED",
    );
  }
  if (isCiEnvironment(input.env)) return locked("off", "CI");
  return { effectiveTier: configuredTier, configuredTier };
}

/** Relay traces follow the telemetry tier, and the OTel SDK kill switches also stop them. */
export const isRelayTracingEnabled = (
  env: Readonly<Record<string, string | undefined>>,
  telemetry?: Omit<Parameters<typeof resolveTelemetryStatus>[0], "env">,
) =>
  Config.all(sdkFlags).pipe(
    Effect.map(
      ({ t2, spec }) =>
        resolveTelemetryStatus({ env, ...telemetry }).effectiveTier !== "off" &&
        !(t2.value ?? spec.value ?? false),
    ),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env))),
    Effect.orDie,
    Effect.runSync,
  );

export type SignalName = "traces" | "metrics" | "logs";

export interface SignalEndpoint {
  readonly url: string;
  readonly export: SignalExport;
  readonly source: OtlpEndpointSource;
  /** The environment variable that set the endpoint, when `source` is `environment`. */
  readonly variable?: string;
}

/**
 * Where one signal exports and how. `T2CODE_OTLP_*_URL` wins outright with
 * T2 Code's own export, then an OTEL endpoint with its own headers and
 * protocol, since `T2CODE_OTLP_HEADERS` was written for a different
 * collector, then the first of `fallbackUrls` with T2 Code's own export.
 */
export const resolveSignalEndpoint = (
  otel: OtelEnvironment,
  signal: SignalName,
  t2: { readonly url: string | undefined; readonly export: SignalExport },
  fallback: { readonly bootstrapUrl: string | undefined; readonly settingsUrl: string | undefined },
): SignalEndpoint | undefined => {
  if (otel.disabled) {
    return undefined;
  }
  const t2Url = blankAsUnset(t2.url);
  if (t2Url !== undefined) {
    return {
      url: t2Url,
      export: t2.export,
      source: "environment",
      variable: `T2CODE_OTLP_${signal.toUpperCase()}_URL`,
    };
  }
  return OtelSignal.$match(otel[signal], {
    Export: ({ url, variable, protocol, headers }): SignalEndpoint => ({
      url,
      export: { protocol, headers, exportIntervalMs: t2.export.exportIntervalMs },
      source: "environment",
      variable,
    }),
    Off: () => undefined,
    Unset: (): SignalEndpoint | undefined => {
      const settingsUrl = blankAsUnset(fallback.settingsUrl);
      // The desktop forwards the saved setting as its bootstrap URL, so only a differing one is
      // the desktop's own.
      const url = blankAsUnset(fallback.bootstrapUrl) ?? settingsUrl;
      if (url === undefined) return undefined;
      if (url !== settingsUrl) return { url, export: t2.export, source: "bootstrap" };
      // A saved endpoint is not the operator's, so it does not get their T2CODE_OTLP_HEADERS.
      return { url, export: { ...t2.export, headers: undefined }, source: "settings" };
    },
  });
};

/** Give OTLP exporters the accepted resource attributes so their own decoding cannot fail. */
export const layerResourceAttributes = (attributes: Readonly<Record<string, string>>) =>
  ConfigProvider.layerAdd(
    ConfigProvider.fromEnv({
      env: {
        [RESOURCE_ATTRIBUTES]: Object.entries(attributes)
          .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
          .join(","),
      },
      preserveEmptyStrings: true,
    }),
    { asPrimary: true },
  );

export const none: OtelEnvironment = {
  disabled: false,
  warnings: [],
  resourceAttributes: {},
  traces: OtelSignal.Unset(),
  metrics: OtelSignal.Unset(),
  logs: OtelSignal.Unset(),
};
