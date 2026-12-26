import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import type { SourceControlProviderInfo } from "@t3tools/contracts/sourceControl";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as BuiltInDrivers from "./builtInDrivers.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  probeSourceControlProvider,
  refineUnknownRemoteProvider,
  type SourceControlProviderDiscoverySpec,
  type UnknownRemoteVerdict,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const PROVIDER_DETECTION_CACHE_CAPACITY = 2_048;
const PROVIDER_DETECTION_CACHE_TTL = Duration.seconds(5);
const UNKNOWN_REMOTE_CACHE_CAPACITY = 512;
const UNKNOWN_REMOTE_CACHE_TTL = Duration.hours(1);
// A status read asks a host that did not answer again at the pace detection is, and waits for
// that probe only through its first second.
const UNANSWERED_RECHECK_INTERVAL = PROVIDER_DETECTION_CACHE_TTL;
const UNANSWERED_RECHECK_WAIT = Duration.seconds(1);

/**
 * Set by reads that run on their own and only report (git status). They settle for what is
 * remembered of a host that did not answer; every other caller waits for the host's answer.
 */
export const StatusRead = Context.Reference<boolean>("t3/sourceControl/StatusRead", {
  defaultValue: () => false,
});

export interface SourceControlProviderRegistration {
  readonly kind: SourceControlProviderKind;
  readonly provider: SourceControlProvider.SourceControlProvider["Service"];
  readonly discovery: SourceControlProviderDiscoverySpec;
}

export interface SourceControlProviderHandle {
  readonly provider: SourceControlProvider.SourceControlProvider["Service"];
  readonly context: SourceControlProvider.SourceControlProviderContext | null;
  /**
   * The forge a CLI's own files name for a host that is not answering. It names the repository;
   * `provider` and `context` stay the unknown host's until it answers, so nothing waits on it.
   */
  readonly offlineProvider?: SourceControlProviderInfo;
}

export class SourceControlProviderRegistry extends Context.Service<
  SourceControlProviderRegistry,
  {
    readonly resolveLink: (
      input: Parameters<SourceControlProvider.ResolveSourceControlLink>[0],
    ) => Effect.Effect<ReturnType<SourceControlProvider.ResolveSourceControlLink>>;
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<
      SourceControlProvider.SourceControlProvider["Service"],
      SourceControlProviderError
    >;
    readonly resolveHandle: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
    }) => Effect.Effect<SourceControlProviderHandle, SourceControlProviderError>;
    readonly resolve: (input: {
      readonly cwd: string;
    }) => Effect.Effect<
      SourceControlProvider.SourceControlProvider["Service"],
      SourceControlProviderError
    >;
    readonly discover: Effect.Effect<ReadonlyArray<SourceControlProviderDiscoveryItem>>;
    /** Changes when a host that had not answered is placed anew; results built on it are stale. */
    readonly unknownRemoteGeneration: () => number;
    /** While true, a status read and any other read of a remote may be given different answers. */
    readonly hasUnansweredRemote: () => boolean;
  }
>()("t3/sourceControl/SourceControlProviderRegistry") {}

function unsupportedProvider(
  kind: SourceControlProviderKind,
): SourceControlProvider.SourceControlProvider["Service"] {
  // Binding context does not create a second provider-operation span.
  return SourceControlProvider.SourceControlProvider.of({
    kind,
    // Unknown hosts, and hosts whose forge a feature flag leaves out, have no readable change
    // requests; return none to avoid poll warnings on every refresh.
    listChangeRequests: Effect.fn("SourceControlProviderRegistry.unsupported.listChangeRequests")(
      () => Effect.succeed([]),
    ),
    getChangeRequest: (input) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "getChangeRequest",
        cwd: input.cwd,
        reference: SourceControlProvider.transportSafeSourceControlErrorValue(input.reference),
        detail: `No ${kind} source control provider is registered.`,
      }),
    createChangeRequest: (input) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "createChangeRequest",
        cwd: input.cwd,
        reference: SourceControlProvider.transportSafeSourceControlErrorValue(input.headSelector),
        detail: `No ${kind} source control provider is registered.`,
      }),
    getRepositoryCloneUrls: (input) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "getRepositoryCloneUrls",
        cwd: input.cwd,
        repository: SourceControlProvider.transportSafeSourceControlErrorValue(input.repository),
        detail: `No ${kind} source control provider is registered.`,
      }),
    createRepository: (input) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "createRepository",
        cwd: input.cwd,
        repository: SourceControlProvider.transportSafeSourceControlErrorValue(input.repository),
        detail: `No ${kind} source control provider is registered.`,
      }),
    getDefaultBranch: (input) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "getDefaultBranch",
        cwd: input.cwd,
        detail: `No ${kind} source control provider is registered.`,
      }),
    checkoutChangeRequest: (input) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "checkoutChangeRequest",
        cwd: input.cwd,
        reference: SourceControlProvider.transportSafeSourceControlErrorValue(input.reference),
        detail: `No ${kind} source control provider is registered.`,
      }),
  });
}

function selectProviderContext(
  remotes: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
  }>,
): SourceControlProvider.SourceControlProviderContext | null {
  const candidates: Array<SourceControlProvider.SourceControlProviderContext> = [];
  for (const remote of remotes) {
    const provider = sourceControlDefinitions.recognizeRemote(remote.url);
    if (provider) {
      candidates.push({
        provider,
        remoteName: remote.name,
        remoteUrl: remote.url,
      });
    }
  }

  return (
    candidates.find((candidate) => candidate.remoteName === "origin") ??
    candidates.find((candidate) => candidate.provider.kind !== "unknown") ??
    candidates[0] ??
    null
  );
}

// A host asks to place a remote it claimed (Forgejo's login lookup), so only it is consulted.
function claimingKind(remoteUrl: string): SourceControlProviderKind | undefined {
  const kind = sourceControlDefinitions.recognizeRemote(remoteUrl)?.kind;
  return kind === "unknown" ? undefined : kind;
}

// An unanswered probe is asked again within seconds, so cwd is irrelevant; equality ignores
// lookup, unlike Data.Class.
class UnknownRemoteLookup {
  readonly key: string;
  readonly lookup: Effect.Effect<UnknownRemoteVerdict>;

  constructor(
    context: SourceControlProvider.SourceControlProviderContext,
    lookup: Effect.Effect<UnknownRemoteVerdict>,
  ) {
    this.lookup = lookup;
    this.key = [
      context.provider.name,
      context.provider.baseUrl,
      context.remoteUrl.trim().replace(/(?<!\/\/[^/]*)[^/:]+\/[^/:]+\/?$/u, ""),
      context.requestedHost ?? "",
    ].join("\n");
  }

  [Equal.symbol](that: unknown): boolean {
    return that instanceof UnknownRemoteLookup && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

function discoveryFingerprint(items: ReadonlyArray<SourceControlProviderDiscoveryItem>): string {
  return JSON.stringify(
    items.map((item) => [
      item.kind,
      item.status,
      item.auth.status,
      Option.getOrNull(item.auth.host),
      item.auth.accounts?.map((account) => [account.host, account.authenticated]) ?? null,
    ]),
  );
}

function bindProviderContext(
  provider: SourceControlProvider.SourceControlProvider["Service"],
  context: SourceControlProvider.SourceControlProviderContext | null,
): SourceControlProvider.SourceControlProvider["Service"] {
  if (context === null) {
    return provider;
  }

  return SourceControlProvider.SourceControlProvider.of({
    ...provider,
    listChangeRequests: Effect.fnUntraced(function* (input) {
      return yield* provider.listChangeRequests({
        ...input,
        context: input.context ?? context,
      });
    }),
    getChangeRequest: Effect.fnUntraced(function* (input) {
      return yield* provider.getChangeRequest({
        ...input,
        context: input.context ?? context,
      });
    }),
    createChangeRequest: Effect.fnUntraced(function* (input) {
      return yield* provider.createChangeRequest({
        ...input,
        context: input.context ?? context,
      });
    }),
    ...(provider.privateChangeRequestRemote === undefined
      ? {}
      : {
          privateChangeRequestRemote: (input) =>
            provider.privateChangeRequestRemote!({
              ...input,
              context: input.context ?? context,
            }),
        }),
    getRepositoryCloneUrls: Effect.fnUntraced(function* (input) {
      return yield* provider.getRepositoryCloneUrls({
        ...input,
        context: input.context ?? context,
      });
    }),
    createRepository: Effect.fnUntraced(function* (input) {
      return yield* provider.createRepository(input);
    }),
    getDefaultBranch: Effect.fnUntraced(function* (input) {
      return yield* provider.getDefaultBranch({
        ...input,
        context: input.context ?? context,
      });
    }),
    checkoutChangeRequest: Effect.fnUntraced(function* (input) {
      return yield* provider.checkoutChangeRequest({
        ...input,
        context: input.context ?? context,
      });
    }),
  });
}

const makeRegistry = Effect.fn("makeSourceControlProviderRegistry")(function* (input: {
  readonly get: (
    kind: SourceControlProviderKind,
  ) => Effect.Effect<SourceControlProvider.SourceControlProvider["Service"] | null>;
  /** One host's spec when `kind` is given, else every host's. */
  readonly discoverySpecs: (
    kind?: SourceControlProviderKind,
  ) => Effect.Effect<ReadonlyArray<SourceControlProviderDiscoverySpec>>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { process } = yield* SourceControlHost.SourceControlHost;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const get: SourceControlProviderRegistry["Service"]["get"] = (kind) =>
    input.get(kind).pipe(Effect.map((provider) => provider ?? unsupportedProvider(kind)));

  const unknownRemoteCache = yield* Cache.makeWith(
    (request: UnknownRemoteLookup) =>
      Effect.zipWith(request.lookup, Clock.currentTimeMillis, (verdict, checkedAtMs) => ({
        verdict,
        checkedAtMs,
      })),
    {
      capacity: UNKNOWN_REMOTE_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? UNKNOWN_REMOTE_CACHE_TTL : Duration.zero),
    },
  );
  const scope = yield* Effect.scope;
  const unansweredRechecks = new Map<
    string,
    {
      readonly startedAtMs: number;
      readonly probe: Fiber.Fiber<{ readonly verdict: UnknownRemoteVerdict }>;
    }
  >();
  let unknownRemoteGeneration = 0;
  const unansweredRemotes = new Set<string>();
  // A verdict some host did not answer for is remembered too, so a status read does not sit
  // through the probe's timeout again. One probe at a time asks the host again, shared by the
  // reads that arrive while it runs.
  const unknownRemoteVerdict = Effect.fnUntraced(function* (request: UnknownRemoteLookup) {
    const askedAtMs = yield* Clock.currentTimeMillis;
    const known = yield* Cache.get(unknownRemoteCache, request);
    if (known.verdict.settled && known.verdict.offline !== true) {
      unansweredRemotes.delete(request.key);
      return known.verdict;
    }
    if (
      !unansweredRemotes.has(request.key) &&
      unansweredRemotes.size >= UNKNOWN_REMOTE_CACHE_CAPACITY
    ) {
      const oldest = unansweredRemotes.keys().next().value;
      if (oldest !== undefined) unansweredRemotes.delete(oldest);
    }
    unansweredRemotes.add(request.key);
    if (known.checkedAtMs >= askedAtMs) return known.verdict;
    const statusRead = yield* StatusRead;
    const now = yield* Clock.currentTimeMillis;
    let recheck = unansweredRechecks.get(request.key);
    if (recheck === undefined) {
      if (statusRead && now - known.checkedAtMs < Duration.toMillis(UNANSWERED_RECHECK_INTERVAL)) {
        return known.verdict;
      }
      const probe = yield* Cache.refresh(unknownRemoteCache, request).pipe(
        Effect.tap(({ verdict }) =>
          Effect.sync(() => {
            if (
              verdict.settled !== known.verdict.settled ||
              verdict.offline !== known.verdict.offline ||
              verdict.provider?.kind !== known.verdict.provider?.kind
            ) {
              unknownRemoteGeneration += 1;
            }
          }),
        ),
        Effect.ensuring(Effect.sync(() => unansweredRechecks.delete(request.key))),
        Effect.forkIn(scope),
      );
      recheck = { startedAtMs: now, probe };
      unansweredRechecks.set(request.key, recheck);
    }
    if (!statusRead) return (yield* Fiber.join(recheck.probe)).verdict;
    const waitMs = Duration.toMillis(UNANSWERED_RECHECK_WAIT) - (now - recheck.startedAtMs);
    if (waitMs <= 0) return known.verdict;
    const answered = yield* Fiber.join(recheck.probe).pipe(Effect.timeoutOption(waitMs));
    return Option.match(answered, {
      onNone: () => known.verdict,
      onSome: ({ verdict }) => verdict,
    });
  });
  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* Stream.runForEach(settingsChanges, () => Cache.invalidateAll(unknownRemoteCache)).pipe(
    Effect.forkScoped,
  );

  let lastDiscovery: string | undefined;

  const refineContext = (
    cwd: string,
    context: SourceControlProvider.SourceControlProviderContext | null,
  ): Effect.Effect<Pick<SourceControlProviderHandle, "context" | "offlineProvider">> =>
    context === null || context.provider.kind !== "unknown"
      ? Effect.succeed({ context })
      : unknownRemoteVerdict(
          new UnknownRemoteLookup(
            context,
            input
              .discoverySpecs(claimingKind(context.remoteUrl))
              .pipe(
                Effect.flatMap((specs) =>
                  refineUnknownRemoteProvider({ specs, process, cwd, context }),
                ),
              ),
          ),
        ).pipe(
          Effect.map(({ provider, offline }) =>
            provider === null
              ? { context }
              : offline
                ? { context, offlineProvider: provider }
                : { context: { ...context, provider } },
          ),
        );

  const detectProviderContext = Effect.fn("SourceControlProviderRegistry.detectProviderContext")(
    function* (cwd: string) {
      const handle = yield* vcsRegistry.resolve({ cwd });
      const remotes = yield* handle.driver.listRemotes(cwd);
      return selectProviderContext(remotes.remotes);
    },
    (effect, cwd) =>
      effect.pipe(
        Effect.mapError(
          (error) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("unknown"),
              operation: "detectProvider",
              cwd,
              detail: "Failed to detect source control provider.",
              cause: error,
            }),
        ),
      ),
  );

  const providerContextCache = yield* Cache.makeWith<
    string,
    SourceControlProvider.SourceControlProviderContext | null,
    SourceControlProviderError
  >(detectProviderContext, {
    capacity: PROVIDER_DETECTION_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? PROVIDER_DETECTION_CACHE_TTL : Duration.zero),
  });

  const resolveHandle: SourceControlProviderRegistry["Service"]["resolveHandle"] = (input) =>
    (input.context === undefined
      ? Cache.get(providerContextCache, input.cwd)
      : Effect.succeed(input.context)
    ).pipe(
      // Placed on every read, so a remembered verdict that has since changed is never kept.
      Effect.flatMap((context) => refineContext(input.cwd, context)),
      Effect.flatMap((refined) => {
        const kind = refined.context?.provider.kind ?? SourceControlProviderKind.make("unknown");
        return get(kind).pipe(
          Effect.map(
            (provider) =>
              ({
                ...refined,
                provider: bindProviderContext(provider, refined.context),
              }) satisfies SourceControlProviderHandle,
          ),
        );
      }),
    );

  return SourceControlProviderRegistry.of({
    resolveLink: Effect.fn("SourceControlProviderRegistry.resolveLink")((link) => {
      if (link.url.protocol !== "https:" || link.url.username || link.url.password) {
        return Effect.undefined;
      }
      const kind = sourceControlDefinitions.recognizeRemote(link.url.href)?.kind;
      return kind
        ? input.get(kind).pipe(Effect.map((provider) => provider?.resolveLink?.(link)))
        : Effect.undefined;
    }),
    get,
    resolveHandle,
    resolve: Effect.fn("SourceControlProviderRegistry.resolve")(function (input) {
      return resolveHandle(input).pipe(Effect.map((handle) => handle.provider));
    }),
    unknownRemoteGeneration: () => unknownRemoteGeneration,
    hasUnansweredRemote: () => unansweredRemotes.size > 0,
    discover: input.discoverySpecs().pipe(
      Effect.flatMap((discoverySpecs) =>
        Effect.forEach(
          discoverySpecs,
          (spec) =>
            probeSourceControlProvider({
              spec,
              process,
              cwd: config.cwd,
            }),
          { concurrency: "unbounded" },
        ),
      ),
      // A CLI installed or signed in since the last check may claim a remote no forge claimed.
      Effect.tap((items) => {
        const fingerprint = discoveryFingerprint(items);
        if (fingerprint === lastDiscovery) return Effect.void;
        const changed = lastDiscovery !== undefined;
        lastDiscovery = fingerprint;
        return changed ? Cache.invalidateAll(unknownRemoteCache) : Effect.void;
      }),
    ),
  });
});

/** @public */
export const makeWithProviders = Effect.fn("makeSourceControlProviderRegistryWithProviders")(
  function (registrations: ReadonlyArray<SourceControlProviderRegistration>) {
    const providers = new Map(
      registrations.map((registration) => [registration.kind, registration.provider]),
    );
    return makeRegistry({
      get: (kind) => Effect.succeed(providers.get(kind) ?? null),
      discoverySpecs: (kind) =>
        Effect.succeed(
          registrations.flatMap((registration) =>
            kind === undefined || registration.kind === kind ? [registration.discovery] : [],
          ),
        ),
    });
  },
);

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  return yield* makeRegistry({
    get: (kind) =>
      drivers.get(kind).pipe(Effect.map((instance) => instance?.sourceControl ?? null)),
    discoverySpecs: (kind) =>
      Effect.forEach(kind === undefined ? drivers.kinds : [kind], (kind) => drivers.get(kind)).pipe(
        Effect.map((instances) => instances.flatMap((instance) => instance?.discovery ?? [])),
      ),
  });
});

export const layer = Layer.effect(SourceControlProviderRegistry, make);
