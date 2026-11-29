import type { PluginDispatchReadiness } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as ProcessRunner from "../../processRunner.ts";
import {
  compareDpVersions,
  decodeVersionedDpJson,
  DP_MIN_VERSION,
  type DpJsonRead,
  locateDp,
  runDpJson,
} from "./dpCommand.ts";

export interface DispatchReadiness {
  readonly current: Effect.Effect<PluginDispatchReadiness>;
  readonly refresh: Effect.Effect<PluginDispatchReadiness>;
  readonly changes: Stream.Stream<void>;
}

const decodeCatalog = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      // dp 0.81.0 emits the catalog without protocol metadata.
      Schema.Struct({
        version: Schema.String,
        type: Schema.optionalKey(Schema.Never),
        v: Schema.optionalKey(Schema.Never),
      }),
      Schema.Struct({
        version: Schema.String,
        type: Schema.Literal("catalog"),
        v: Schema.Literal(1),
      }),
    ]),
  ),
);
const dpVersion = /^v?\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?$/;

function decodeCatalogVersion(stdout: string): DpJsonRead<string> {
  const catalog = decodeCatalog(stdout);
  const version = Option.isSome(catalog) ? catalog.value.version.trim() : "";
  return dpVersion.test(version)
    ? { kind: "ok", value: version }
    : { kind: "incompatible", detail: "catalog-version-unreadable" };
}

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const TabCapsJson = Schema.Struct({
  available: Schema.Boolean,
  reason: optionalText,
  tmux_version: optionalText,
  claude_found: Schema.Boolean,
  claude_version: optionalText,
  messaging: Schema.Struct({ usable: Schema.Boolean, reason: optionalText }),
});

const textOrNull = (value: string | null | undefined) => value || null;

type ReadinessServices = FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner;

const probe = Effect.fn("DispatchReadiness.probe")(function* (): Effect.fn.Return<
  Omit<PluginDispatchReadiness, "checkedAt">,
  never,
  ReadinessServices
> {
  const path = yield* locateDp;
  const dp = { path, version: null, minimumVersion: DP_MIN_VERSION, detail: null };
  const unchecked = {
    tmux: { available: false, version: null, reason: null },
    claude: { found: false, version: null },
    messaging: { usable: false, reason: null },
  };
  if (path === null) {
    return {
      ...unchecked,
      dp: { ...dp, status: "missing" },
      steering: { available: false, reason: "dp-missing" },
    };
  }

  const catalog = yield* runDpJson(path, ["catalog", "--json"], decodeCatalogVersion);
  const version = catalog.kind === "ok" ? catalog.value : null;
  if (version === null || compareDpVersions(version, DP_MIN_VERSION) < 0) {
    return {
      ...unchecked,
      dp: {
        ...dp,
        status: "incompatible",
        version,
        detail: "detail" in catalog ? catalog.detail : null,
      },
      steering: { available: false, reason: "dp-incompatible" },
    };
  }

  const caps = yield* runDpJson(path, ["tab", "caps", "--json"], (stdout) =>
    decodeVersionedDpJson(stdout, "tab-caps", TabCapsJson),
  );
  if (caps.kind !== "ok") {
    return {
      ...unchecked,
      dp: {
        ...dp,
        status: caps.kind === "failed" ? "failed" : "incompatible",
        version,
        detail: "detail" in caps ? caps.detail : null,
      },
      steering: {
        available: false,
        reason: caps.kind === "failed" ? "terminal-unavailable" : "dp-incompatible",
      },
    };
  }

  const tabs = caps.value;
  const reason = !tabs.available
    ? "terminal-unavailable"
    : !tabs.claude_found
      ? "tool-missing"
      : null;
  return {
    dp: { ...dp, status: "ok", version },
    tmux: {
      available: tabs.available,
      version: textOrNull(tabs.tmux_version),
      reason: textOrNull(tabs.reason),
    },
    claude: { found: tabs.claude_found, version: textOrNull(tabs.claude_version) },
    messaging: { usable: tabs.messaging.usable, reason: textOrNull(tabs.messaging.reason) },
    steering: { available: reason === null, reason },
  };
});

export const makeDispatchReadiness = Effect.fn("DispatchReadiness.make")(function* (options: {
  readonly ttl: Duration.Input;
}): Effect.fn.Return<DispatchReadiness, never, ReadinessServices> {
  const services = yield* Effect.context<ReadinessServices>();
  const clock = yield* Clock.Clock;
  const ttl = Duration.fromInputUnsafe(options.ttl);
  const signals = yield* PubSub.unbounded<void>();
  const compute = Effect.gen(function* () {
    const value = yield* probe();
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return { ...value, checkedAt };
  }).pipe(Effect.provideContext(services));

  let cached: { readonly value: PluginDispatchReadiness; readonly completedAt: bigint } | undefined;
  let inFlight: Deferred.Deferred<PluginDispatchReadiness> | undefined;

  const read = Effect.fn("DispatchReadiness.read")((force: boolean) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (
          !force &&
          cached !== undefined &&
          Duration.isLessThan(
            Duration.nanos(clock.monotonicTimeNanosUnsafe() - cached.completedAt),
            ttl,
          )
        ) {
          return cached.value;
        }
        if (inFlight !== undefined) return yield* restore(Deferred.await(inFlight));

        const pending = Deferred.makeUnsafe<PluginDispatchReadiness>();
        inFlight = pending;
        // An interrupted caller still has to release the callers sharing its probe.
        const result = yield* Effect.exit(restore(compute));
        if (Exit.isSuccess(result)) {
          const changed = cached === undefined || !Equal.equals(cached.value, result.value);
          cached = { value: result.value, completedAt: clock.monotonicTimeNanosUnsafe() };
          if (changed) yield* PubSub.publish(signals, undefined);
        }
        inFlight = undefined;
        yield* Deferred.done(pending, result);
        return yield* result;
      }),
    ),
  );

  return { current: read(false), refresh: read(true), changes: Stream.fromPubSub(signals) };
});
