import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type SourceControlProviderDiscoveryItem,
  type SourceControlProviderInfo,
} from "@t3tools/contracts/sourceControl";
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
import * as VcsProcess from "../vcs/VcsProcess.ts";

const PROVIDER_DETECTION_CACHE_CAPACITY = 2_048;
const PROVIDER_DETECTION_CACHE_TTL = Duration.seconds(5);
const UNKNOWN_REMOTE_CACHE_CAPACITY = 512;
const UNKNOWN_REMOTE_CACHE_TTL = Duration.hours(1);
const OFFLINE_HOST_RECHECK_MS = 15_000;
/** Long enough for a host that is back to answer the read that rechecks it. */
const OFFLINE_HOST_RECHECK_WAIT_MS = 1_000;

/**
 * Set by reads that run on their own, such as git status. While a host stays offline they take what
 * the last probe found and leave the next one to the background; other callers wait for a new probe.
 * `VcsProcess.Background` work counts as set.
 */
export const AcceptOfflineHost = Context.Reference<boolean>(
  "t3/sourceControl/SourceControlProviderRegistry/AcceptOfflineHost",
  { defaultValue: () => false },
);

export interface SourceControlProviderRegistration {
  readonly kind: SourceControlProviderKind;
  readonly provider: SourceControlProvider.SourceControlProvider["Service"];
  readonly discovery: SourceControlProviderDiscoverySpec;
}

export interface SourceControlProviderHandle {
  readonly provider: SourceControlProvider.SourceControlProvider["Service"];
  readonly context: SourceControlProvider.SourceControlProviderContext | null;
  /**
   * What a stored login says the host is while it does not answer. For display: `provider` and
   * `context` stay unknown, so nothing calls the unreachable host's API.
   */
  readonly offlineProvider?: SourceControlProviderInfo;
}

interface RefinedContext {
  readonly context: SourceControlProvider.SourceControlProviderContext | null;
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

// Failed probes are not cached, so cwd is irrelevant; equality ignores lookup, unlike Data.Class.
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

interface OfflineRemote {
  readonly verdict: UnknownRemoteVerdict;
  readonly probedAt: number;
  recheck?: { readonly startedAt: number; readonly fiber: Fiber.Fiber<UnknownRemoteVerdict> };
}

const acceptsOfflineHost = Effect.gen(function* () {
  return (yield* AcceptOfflineHost) || (yield* VcsProcess.Background);
});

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
    (request: UnknownRemoteLookup) => request.lookup,
    {
      capacity: UNKNOWN_REMOTE_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.settled && !exit.value.unconfirmed
          ? UNKNOWN_REMOTE_CACHE_TTL
          : Duration.zero,
    },
  );
  // Remotes whose last probe got no answer from a host with a stored login.
  const offlineRemotes = new Map<string, OfflineRemote>();
  const forgetRemotes = Effect.suspend(() => {
    offlineRemotes.clear();
    return Cache.invalidateAll(unknownRemoteCache);
  });
  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* Stream.runForEach(settingsChanges, () => forgetRemotes).pipe(Effect.forkScoped);
  const scope = yield* Effect.scope;

  const probeRemote = Effect.fnUntraced(function* (request: UnknownRemoteLookup) {
    const verdict = yield* Cache.get(unknownRemoteCache, request);
    if (verdict.unconfirmed && verdict.provider !== null) {
      const oldest = offlineRemotes.keys().next().value;
      if (oldest !== undefined && offlineRemotes.size >= UNKNOWN_REMOTE_CACHE_CAPACITY) {
        offlineRemotes.delete(oldest);
      }
      const probedAt = yield* Clock.currentTimeMillis;
      offlineRemotes.set(request.key, { verdict, probedAt });
    } else {
      offlineRemotes.delete(request.key);
    }
    return verdict;
  });

  const resolveUnknownRemote = Effect.fnUntraced(function* (
    request: UnknownRemoteLookup,
    maxOfflineAgeMs: number,
  ) {
    const offline = offlineRemotes.get(request.key);
    if (offline === undefined) return yield* probeRemote(request);
    const now = yield* Clock.currentTimeMillis;
    if (now - offline.probedAt < maxOfflineAgeMs) return offline.verdict;
    if (!(yield* acceptsOfflineHost)) return yield* probeRemote(request);
    if (offline.recheck === undefined && now - offline.probedAt >= OFFLINE_HOST_RECHECK_MS) {
      const fiber = yield* probeRemote(request).pipe(
        Effect.provideService(VcsProcess.Background, true),
        Effect.forkIn(scope),
      );
      offline.recheck = { startedAt: now, fiber };
    }
    if (offline.recheck === undefined) return offline.verdict;
    const waitMs = offline.recheck.startedAt + OFFLINE_HOST_RECHECK_WAIT_MS - now;
    if (waitMs <= 0) return offline.verdict;
    return yield* Fiber.join(offline.recheck.fiber).pipe(
      Effect.timeoutOption(waitMs),
      Effect.map(Option.getOrElse(() => offline.verdict)),
    );
  });

  let lastDiscovery: string | undefined;

  const refineContext = (
    cwd: string,
    context: SourceControlProvider.SourceControlProviderContext | null,
    maxOfflineAgeMs = 0,
  ): Effect.Effect<RefinedContext> =>
    context === null || context.provider.kind !== "unknown"
      ? Effect.succeed({ context })
      : resolveUnknownRemote(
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
          maxOfflineAgeMs,
        ).pipe(
          Effect.map(({ provider, unconfirmed }) => {
            if (provider === null) return { context };
            return unconfirmed
              ? { context, offlineProvider: provider }
              : { context: { ...context, provider } };
          }),
        );

  const detectProviderContext = Effect.fn("SourceControlProviderRegistry.detectProviderContext")(
    function* (cwd: string) {
      const handle = yield* vcsRegistry.resolve({ cwd }).pipe(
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
      );
      const remotes = yield* handle.driver.listRemotes(cwd).pipe(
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
      );
      return yield* refineContext(cwd, selectProviderContext(remotes.remotes));
    },
  );

  const providerContextCache = yield* Cache.makeWith<
    string,
    RefinedContext,
    SourceControlProviderError
  >(detectProviderContext, {
    capacity: PROVIDER_DETECTION_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? PROVIDER_DETECTION_CACHE_TTL : Duration.zero),
  });

  const refineCheckout = Effect.fnUntraced(function* (cwd: string) {
    const cached = yield* Cache.get(providerContextCache, cwd);
    if (cached.offlineProvider === undefined || (yield* acceptsOfflineHost)) return cached;
    // A read that accepts an offline host may have cached an older answer than this one may use.
    return yield* refineContext(
      cwd,
      cached.context,
      Duration.toMillis(PROVIDER_DETECTION_CACHE_TTL),
    );
  });

  const resolveHandle: SourceControlProviderRegistry["Service"]["resolveHandle"] = (input) =>
    (input.context === undefined
      ? refineCheckout(input.cwd)
      : refineContext(input.cwd, input.context)
    ).pipe(
      Effect.flatMap(({ context, offlineProvider }) => {
        const kind = context?.provider.kind ?? SourceControlProviderKind.make("unknown");
        return get(kind).pipe(
          Effect.map(
            (provider) =>
              ({
                provider: bindProviderContext(provider, context),
                context,
                ...(offlineProvider === undefined ? {} : { offlineProvider }),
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
        return changed ? forgetRemotes : Effect.void;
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
