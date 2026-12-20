import {
  isMeituanServiceEnabled,
  type ServerSettings,
  type SourceControlDiscoveryResult,
  type VcsDiscoveryItem,
  type VcsDriverKind,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import { refreshPathFromLoginShell } from "../os-jank.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  detailFromCause,
  failedProbeHint,
  firstNonEmptyLine,
  isExecutableOnPath,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

interface DiscoveryProbe {
  readonly label: string;
  readonly executable?: string;
  readonly versionArgs?: ReadonlyArray<string>;
  readonly implemented: boolean;
  readonly installHint: string;
}

type VcsProbe = DiscoveryProbe & {
  readonly kind: VcsDriverKind;
  readonly executable: string;
  readonly versionArgs: ReadonlyArray<string>;
};

interface DiscoveryProbeResult<Kind extends string> {
  readonly kind: Kind;
  readonly label: string;
  readonly executable?: string;
  readonly implemented: boolean;
  readonly status: "available" | "missing";
  readonly version: Option.Option<string>;
  readonly installHint: string;
  readonly detail: Option.Option<string>;
}

const VCS_PROBES: ReadonlyArray<VcsProbe> = [
  {
    kind: "git",
    label: "Git",
    executable: "git",
    versionArgs: ["--version"],
    implemented: true,
    installHint: "Install Git from https://git-scm.com/downloads or with your package manager.",
  },
  {
    kind: "jj",
    label: "Jujutsu",
    executable: "jj",
    versionArgs: ["--version"],
    implemented: false,
    installHint: "Install Jujutsu with `brew install jj` or from https://github.com/jj-vcs/jj.",
  },
];

const DISCOVERY_CACHE_TTL = Duration.minutes(2);
const DISCOVERY_CACHE_TTL_MS = Duration.toMillis(DISCOVERY_CACHE_TTL);

const discoverySettingsSlice = (settings: ServerSettings) => ({
  sourceControlHosts: settings.sourceControlHosts,
  secretProviders: settings.secretProviders,
  meituanSourceControl: isMeituanServiceEnabled(settings, "sourceControl"),
});

interface DiscoveryCacheState {
  readonly generation: number;
  readonly cached: {
    readonly value: SourceControlDiscoveryResult;
    readonly expiresAt: number;
  } | null;
  readonly inFlight: Option.Option<{
    readonly generation: number;
    readonly completion: Deferred.Deferred<SourceControlDiscoveryResult>;
  }>;
}

export class SourceControlDiscovery extends Context.Service<
  SourceControlDiscovery,
  {
    /** Cached single-flight discovery for interactive callers. */
    readonly discover: Effect.Effect<SourceControlDiscoveryResult>;
    /** Bypasses the cache, for an explicit user refresh. */
    readonly refresh: Effect.Effect<SourceControlDiscoveryResult>;
    /** Drops the cached answer, such as after credentials or settings change. */
    readonly invalidate: Effect.Effect<void>;
  }
>()("t3/sourceControl/SourceControlDiscovery") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const process = yield* VcsProcess.VcsProcess;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  // Discovery re-reads the login shell so a tool installed since launch
  // resolves here and in every later spawn. Thread views, the palette and
  // mobile also run discovery, so one interactive shell serves a short window.
  const refreshPath = yield* refreshPathFromLoginShell().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.cachedWithTTL(Duration.seconds(10)),
  );

  const probe = <Kind extends VcsDriverKind>(
    input: VcsProbe & { readonly kind: Kind },
  ): Effect.Effect<DiscoveryProbeResult<Kind>> => {
    const executable = input.executable;
    const versionArgs = input.versionArgs;

    return process
      .run({
        operation: "source-control.discovery.probe",
        command: executable,
        args: versionArgs,
        cwd: config.cwd,
        timeoutMs: 5_000,
        maxOutputBytes: 8_000,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.map(
          (result) =>
            ({
              kind: input.kind,
              label: input.label,
              executable,
              implemented: input.implemented,
              status: "available" as const,
              version: Option.orElse(firstNonEmptyLine(result.stdout), () =>
                firstNonEmptyLine(result.stderr),
              ),
              installHint: input.installHint,
              detail: Option.none<string>(),
            }) satisfies DiscoveryProbeResult<Kind>,
        ),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const installHint = yield* failedProbeHint(input, cause);
            return {
              kind: input.kind,
              label: input.label,
              executable,
              implemented: input.implemented,
              status: "missing" as const,
              version: Option.none<string>(),
              installHint,
              detail: detailFromCause(cause),
            } satisfies DiscoveryProbeResult<Kind>;
          }),
        ),
      );
  };

  const executeDiscovery = Effect.andThen(
    refreshPath,
    Effect.all(
      {
        versionControlSystems: Effect.all(
          VCS_PROBES.map((entry) =>
            Effect.flatMap(isExecutableOnPath(entry.executable), (found) =>
              found
                ? probe(entry)
                : Effect.succeed({
                    kind: entry.kind,
                    label: entry.label,
                    executable: entry.executable,
                    implemented: entry.implemented,
                    status: "missing" as const,
                    version: Option.none<string>(),
                    installHint: entry.installHint,
                    detail: Option.none<string>(),
                  }),
            ),
          ) as ReadonlyArray<Effect.Effect<VcsDiscoveryItem>>,
          { concurrency: "unbounded" },
        ),
        sourceControlProviders: sourceControlProviders.discover,
      },
      { concurrency: "unbounded" },
    ),
  );

  const stateRef = yield* Ref.make<DiscoveryCacheState>({
    generation: 0,
    cached: null,
    inFlight: Option.none(),
  });
  const invalidate = Ref.update(stateRef, (state) => ({
    generation: state.generation + 1,
    cached: null,
    inFlight: Option.none(),
  }));
  // Credential/settings changes can change what discovery reports; drop the cached answer.
  const serverSettings = yield* Effect.serviceOption(Settings.ServerSettingsService);
  if (Option.isSome(serverSettings)) {
    const settingsChanges = yield* serverSettings.value.subscribeChanges;
    let lastDiscoverySettings = yield* serverSettings.value.getSettings.pipe(
      Effect.map(discoverySettingsSlice),
      Effect.orElseSucceed(() => null),
    );
    yield* Stream.runForEach(settingsChanges, (next) => {
      const slice = discoverySettingsSlice(next);
      if (lastDiscoverySettings !== null && Equal.equals(lastDiscoverySettings, slice)) {
        return Effect.void;
      }
      lastDiscoverySettings = slice;
      return invalidate;
    }).pipe(Effect.forkScoped);
  }

  type DiscoveryDecision =
    | { readonly _tag: "hit"; readonly value: SourceControlDiscoveryResult }
    | {
        readonly _tag: "join";
        readonly completion: Deferred.Deferred<SourceControlDiscoveryResult>;
      }
    | {
        readonly _tag: "owner";
        readonly completion: Deferred.Deferred<SourceControlDiscoveryResult>;
        readonly generation: number;
      };

  const discover: Effect.Effect<SourceControlDiscoveryResult> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const decision = yield* Ref.modify(
      stateRef,
      (state): readonly [DiscoveryDecision, DiscoveryCacheState] => {
        if (state.cached !== null && state.cached.expiresAt > now) {
          return [{ _tag: "hit", value: state.cached.value }, state];
        }
        if (Option.isSome(state.inFlight) && state.inFlight.value.generation === state.generation) {
          return [{ _tag: "join", completion: state.inFlight.value.completion }, state];
        }
        const completion = Deferred.makeUnsafe<SourceControlDiscoveryResult>();
        return [
          { _tag: "owner", completion, generation: state.generation },
          {
            ...state,
            cached: null,
            inFlight: Option.some({ generation: state.generation, completion }),
          },
        ];
      },
    );
    if (decision._tag === "hit") return decision.value;
    if (decision._tag === "join") return yield* Deferred.await(decision.completion);

    const { completion, generation } = decision;
    const run = executeDiscovery.pipe(
      Effect.tap((value) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((finishedAt) =>
            Ref.update(stateRef, (state) =>
              state.generation === generation
                ? {
                    ...state,
                    cached: {
                      value,
                      expiresAt: finishedAt + DISCOVERY_CACHE_TTL_MS,
                    },
                  }
                : state,
            ),
          ),
        ),
      ),
      Effect.onExit((exit) =>
        Ref.update(stateRef, (state) =>
          Option.isSome(state.inFlight) && state.inFlight.value.completion === completion
            ? { ...state, inFlight: Option.none() }
            : state,
        ).pipe(Effect.andThen(Deferred.done(completion, exit))),
      ),
    );
    // Detached so the first caller leaving cannot interrupt probes other callers joined.
    yield* run.pipe(Effect.forkIn(serviceScope, { startImmediately: true }));
    return yield* Deferred.await(completion);
  });

  const refresh = Ref.update(stateRef, (state) => ({
    generation: state.generation + 1,
    cached: null,
    inFlight: Option.none(),
  })).pipe(Effect.andThen(discover));

  return SourceControlDiscovery.of({ discover, refresh, invalidate });
});

export const layer = Layer.effect(SourceControlDiscovery, make);
