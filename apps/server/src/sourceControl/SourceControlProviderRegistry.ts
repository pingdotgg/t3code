import {
  SourceControlProviderKind,
  SourceControlProviderError,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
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
const UNCONFIRMED_HOST_LOOKUP_TIMEOUT = Duration.seconds(3);
const UNCONFIRMED_HOST_RETRY_INTERVAL = Duration.seconds(30);

export interface SourceControlProviderRegistration {
  readonly kind: SourceControlProviderKind;
  readonly provider: SourceControlProvider.SourceControlProvider["Service"];
  readonly discovery: SourceControlProviderDiscoverySpec;
}

export interface SourceControlProviderHandle {
  readonly provider: SourceControlProvider.SourceControlProvider["Service"];
  readonly context: SourceControlProvider.SourceControlProviderContext | null;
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
        Exit.isSuccess(exit) && exit.value.settled ? UNKNOWN_REMOTE_CACHE_TTL : Duration.zero,
    },
  );
  const settingsChanges = yield* serverSettings.subscribeChanges;
  yield* Stream.runForEach(settingsChanges, () => Cache.invalidateAll(unknownRemoteCache)).pipe(
    Effect.forkScoped,
  );

  // Hosts, by base URL, claimed from a stored login that have not answered since, and when to ask
  // each again. Git status waits on the lookup, so an unreachable host must not hold it.
  const unconfirmedHosts = new Map<string, number>();
  const boundUnconfirmedLookups = (
    provider: SourceControlProvider.SourceControlProvider["Service"],
    context: SourceControlProvider.SourceControlProviderContext | null,
  ): SourceControlProvider.SourceControlProvider["Service"] => {
    const host = context?.provider.baseUrl;
    if (host === undefined || !unconfirmedHosts.has(host)) return provider;
    const { createsChangeRequestsIn } = provider;
    const askBriefly = Effect.fnUntraced(function* <A, E>(lookup: Effect.Effect<A, E>) {
      if ((yield* Clock.currentTimeMillis) < (unconfirmedHosts.get(host) ?? 0)) {
        return Option.none<A>();
      }
      const answer = yield* Effect.timeoutOption(lookup, UNCONFIRMED_HOST_LOOKUP_TIMEOUT);
      if (Option.isNone(answer) && unconfirmedHosts.has(host)) {
        const now = yield* Clock.currentTimeMillis;
        unconfirmedHosts.set(host, now + Duration.toMillis(UNCONFIRMED_HOST_RETRY_INTERVAL));
      }
      return answer;
    });
    return SourceControlProvider.SourceControlProvider.of({
      ...provider,
      listChangeRequests: Effect.fnUntraced(function* (input) {
        const lookup = provider
          .listChangeRequests(input)
          .pipe(Effect.tap(() => Effect.sync(() => unconfirmedHosts.delete(host))));
        // Only the automatic lookup asks for every state; one a user started may take its time.
        if (input.state !== "all" || !unconfirmedHosts.has(host)) return yield* lookup;
        const answer = yield* askBriefly(lookup);
        if (Option.isSome(answer)) return answer.value;
        return yield* new SourceControlProviderError({
          provider: provider.kind,
          operation: "listChangeRequests",
          cwd: input.cwd,
          detail: "The host did not answer in time.",
        });
      }),
      ...(createsChangeRequestsIn === undefined
        ? {}
        : {
            // An unread target counts as this repository, as it does when the read fails.
            createsChangeRequestsIn: (input) =>
              askBriefly(createsChangeRequestsIn(input)).pipe(
                Effect.map(Option.getOrElse(() => true)),
              ),
          }),
    });
  };

  let lastDiscovery: string | undefined;

  const refineContext = (
    cwd: string,
    context: SourceControlProvider.SourceControlProviderContext | null,
  ): Effect.Effect<SourceControlProvider.SourceControlProviderContext | null> =>
    context === null || context.provider.kind !== "unknown"
      ? Effect.succeed(context)
      : Cache.get(
          unknownRemoteCache,
          new UnknownRemoteLookup(
            context,
            input.discoverySpecs(claimingKind(context.remoteUrl)).pipe(
              Effect.flatMap((specs) =>
                refineUnknownRemoteProvider({ specs, process, cwd, context }),
              ),
              Effect.tap(({ provider, unconfirmed }) =>
                Effect.sync(() => {
                  if (provider === null) return;
                  if (!unconfirmed) unconfirmedHosts.delete(provider.baseUrl);
                  else if (!unconfirmedHosts.has(provider.baseUrl))
                    unconfirmedHosts.set(provider.baseUrl, 0);
                }),
              ),
            ),
          ),
        ).pipe(Effect.map(({ provider }) => (provider ? { ...context, provider } : context)));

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
    SourceControlProvider.SourceControlProviderContext | null,
    SourceControlProviderError
  >(detectProviderContext, {
    capacity: PROVIDER_DETECTION_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? PROVIDER_DETECTION_CACHE_TTL : Duration.zero),
  });

  const resolveHandle: SourceControlProviderRegistry["Service"]["resolveHandle"] = (input) =>
    (input.context === undefined
      ? Cache.get(providerContextCache, input.cwd)
      : refineContext(input.cwd, input.context)
    ).pipe(
      Effect.flatMap((context) => {
        const kind = context?.provider.kind ?? SourceControlProviderKind.make("unknown");
        return get(kind).pipe(
          Effect.map(
            (provider) =>
              ({
                provider: boundUnconfirmedLookups(bindProviderContext(provider, context), context),
                context,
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
