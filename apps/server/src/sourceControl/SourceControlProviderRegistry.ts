import { SourceControlProviderKind, isMeituanServiceEnabled } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import {
  SourceControlProviderError,
  type SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";

import * as BuiltInDrivers from "./builtInDrivers.ts";
import { selectRequirementRemote, sourceControlDefinitions } from "./sourceControlDefinitions.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  cliSearchPathKey,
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
const PROVIDER_DISCOVERY_PROBE_TIMEOUT = Duration.seconds(5);
const UNKNOWN_REMOTE_CACHE_CAPACITY = 512;
const UNKNOWN_REMOTE_CACHE_TTL = Duration.hours(1);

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
    readonly resolveRepositoryContext: (input: {
      readonly cwd: string;
      readonly context: SourceControlProvider.SourceControlProviderContext;
    }) => Effect.Effect<
      SourceControlProvider.SourceControlProviderContext | null,
      SourceControlProviderError
    >;
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<
      SourceControlProvider.SourceControlProvider["Service"],
      SourceControlProviderError
    >;
    readonly resolveHandle: (input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly issueRemoteHint?: SourceControlProvider.SourceControlProviderContext | null;
      readonly refresh?: boolean;
    }) => Effect.Effect<SourceControlProviderHandle, SourceControlProviderError>;
    readonly resolve: (input: {
      readonly cwd: string;
      readonly refresh?: boolean;
    }) => Effect.Effect<
      SourceControlProvider.SourceControlProvider["Service"],
      SourceControlProviderError
    >;
    readonly discover: Effect.Effect<ReadonlyArray<SourceControlProviderDiscoveryItem>>;
  }
>()("t3/sourceControl/SourceControlProviderRegistry") {}

function unsupportedProvider(
  kind: SourceControlProviderKind,
  disabled = false,
): SourceControlProvider.SourceControlProvider["Service"] {
  // Binding context does not create a second provider-operation span.
  return SourceControlProvider.SourceControlProvider.of({
    kind,
    // Unknown hosts have no readable change requests; return none to avoid poll warnings on every refresh.
    listChangeRequests: (input) =>
      kind === "unknown" || disabled
        ? Effect.succeed([])
        : new SourceControlProviderError({
            provider: kind,
            operation: "listChangeRequests",
            cwd: input.cwd,
            detail: `No ${kind} source control provider is registered.`,
          }),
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
    cliPath: string,
    lookup: Effect.Effect<UnknownRemoteVerdict>,
  ) {
    this.lookup = lookup;
    this.key = [
      cliPath,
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
    input.get(kind).pipe(
      Effect.flatMap((provider) => {
        const resolved = provider ?? unsupportedProvider(kind);
        if (kind !== "meituan") return Effect.succeed(resolved);
        return serverSettings.getSettings.pipe(
          Effect.map((settings) => {
            const codeEnabled = isMeituanServiceEnabled(settings, "sourceControl");
            const issuesEnabled = isMeituanServiceEnabled(settings, "requirements");
            if (codeEnabled && issuesEnabled) return resolved;
            const { issueBoard, issues, discoverIssueSources, ...codeProvider } = resolved;
            return {
              ...(codeEnabled ? codeProvider : unsupportedProvider(kind, true)),
              ...(issuesEnabled && issueBoard ? { issueBoard } : {}),
              ...(codeEnabled && issuesEnabled && issues ? { issues } : {}),
              ...(codeEnabled && issuesEnabled && discoverIssueSources
                ? { discoverIssueSources }
                : {}),
            };
          }),
          Effect.mapError(
            (cause) =>
              new SourceControlProviderError({
                provider: kind,
                operation: "get",
                cwd: config.cwd,
                detail: "Could not read integration settings.",
                cause,
              }),
          ),
        );
      }),
    );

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

  let lastDiscovery: string | undefined;

  const refineContext = (
    cwd: string,
    context: SourceControlProvider.SourceControlProviderContext | null,
    requireSettled = false,
  ): Effect.Effect<
    SourceControlProvider.SourceControlProviderContext | null,
    SourceControlProviderError
  > =>
    context === null || context.provider.kind !== "unknown"
      ? Effect.succeed(context)
      : HostProcess.Environment.pipe(
          Effect.flatMap((environment) =>
            Cache.get(
              unknownRemoteCache,
              new UnknownRemoteLookup(
                context,
                cliSearchPathKey(environment, cwd),
                input
                  .discoverySpecs(claimingKind(context.remoteUrl))
                  .pipe(
                    Effect.flatMap((specs) =>
                      refineUnknownRemoteProvider({ specs, process, cwd, context }),
                    ),
                  ),
              ),
            ),
          ),
          Effect.flatMap(({ provider, settled }) =>
            requireSettled && !settled
              ? Effect.fail(
                  new SourceControlProviderError({
                    provider: context.provider.kind,
                    operation: "detectProvider",
                    cwd,
                    detail: "Could not confirm the repository provider.",
                  }),
                )
              : Effect.succeed(provider ? { ...context, provider } : context),
          ),
        );

  const readProviderRemotes = Effect.fn("SourceControlProviderRegistry.readProviderRemotes")(
    (cwd: string) =>
      Effect.gen(function* () {
        const handle = yield* vcsRegistry.resolve({ cwd });
        const remotes = yield* handle.driver.listRemotes(cwd);
        return remotes.remotes;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("unknown"),
              operation: "detectProvider",
              cwd,
              detail: "Failed to detect source control provider.",
              cause,
            }),
        ),
      ),
  );

  const readIssueRemotes = Effect.fn("SourceControlProviderRegistry.readIssueRemotes")(
    (cwd: string) =>
      Effect.gen(function* () {
        const handle = yield* vcsRegistry.detect({ cwd });
        if (handle === null) return null;
        const remotes = yield* handle.driver.listRemotes(cwd);
        return remotes.remotes;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new SourceControlProviderError({
              provider: SourceControlProviderKind.make("unknown"),
              operation: "detectProvider",
              cwd,
              detail: "Failed to detect source control provider.",
              cause,
            }),
        ),
      ),
  );

  const issueRemotes = yield* Cache.makeWith(readIssueRemotes, {
    capacity: PROVIDER_DETECTION_CACHE_CAPACITY,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && exit.value !== null ? PROVIDER_DETECTION_CACHE_TTL : Duration.zero,
  });
  const detectIssueContext = Effect.fn("SourceControlProviderRegistry.detectIssueContext")(
    function* (
      cwd: string,
      hint: SourceControlProvider.SourceControlProviderContext | null,
      refresh = false,
    ) {
      if (refresh) yield* Cache.invalidate(issueRemotes, cwd);
      const remotes = yield* Cache.get(issueRemotes, cwd);
      if (remotes === null) return null;
      const selected = selectRequirementRemote(remotes);
      if (!selected) return null;
      const context =
        hint?.remoteUrl === selected.remoteUrl
          ? { ...selected, provider: hint.provider }
          : selected;
      return yield* refineContext(cwd, context);
    },
  );
  const detectProviderContext = Effect.fn("SourceControlProviderRegistry.detectProviderContext")(
    function* (cwd: string) {
      return yield* refineContext(cwd, selectProviderContext(yield* readProviderRemotes(cwd)));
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
    (input.issueRemoteHint !== undefined
      ? detectIssueContext(input.cwd, input.issueRemoteHint, input.refresh)
      : input.context === undefined
        ? (input.refresh ? Cache.invalidate(providerContextCache, input.cwd) : Effect.void).pipe(
            Effect.andThen(Cache.get(providerContextCache, input.cwd)),
          )
        : refineContext(input.cwd, input.context)
    ).pipe(
      Effect.flatMap((context) => {
        const kind = context?.provider.kind ?? SourceControlProviderKind.make("unknown");
        return get(kind).pipe(
          Effect.map(
            (provider) =>
              ({
                provider: bindProviderContext(provider, context),
                context,
              }) satisfies SourceControlProviderHandle,
          ),
        );
      }),
    );

  return SourceControlProviderRegistry.of({
    resolveRepositoryContext: Effect.fn("SourceControlProviderRegistry.resolveRepositoryContext")(
      ({ cwd, context }) => refineContext(cwd, context, true),
    ),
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
    discover: serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((settings) =>
        input.discoverySpecs().pipe(
          Effect.flatMap((discoverySpecs) =>
            Effect.forEach(
              discoverySpecs.filter(
                (spec) =>
                  spec.kind !== "meituan" || isMeituanServiceEnabled(settings, "sourceControl"),
              ),
              (spec) => {
                const unavailable = (detail: string): SourceControlProviderDiscoveryItem => ({
                  kind: spec.kind,
                  label: spec.label,
                  status: "missing",
                  version: Option.none<string>(),
                  installHint: spec.installHint,
                  detail: Option.some(detail),
                  auth: {
                    status: "unknown",
                    account: Option.none(),
                    host: Option.none(),
                    detail: Option.some(detail),
                  },
                });
                return Effect.exit(
                  probeSourceControlProvider({
                    spec,
                    process,
                    cwd: config.cwd,
                  }).pipe(Effect.timeoutOption(PROVIDER_DISCOVERY_PROBE_TIMEOUT)),
                ).pipe(
                  Effect.flatMap((exit) => {
                    if (Exit.isSuccess(exit)) {
                      return Effect.succeed(
                        Option.getOrElse(exit.value, () =>
                          unavailable("The provider probe timed out. Refresh to try again."),
                        ),
                      );
                    }
                    if (Cause.hasInterruptsOnly(exit.cause)) return Effect.interrupt;
                    return Effect.logWarning("source control provider discovery probe failed", {
                      kind: spec.kind,
                      cause: Cause.pretty(exit.cause),
                    }).pipe(
                      Effect.as(unavailable("The provider probe failed. Refresh to try again.")),
                    );
                  }),
                );
              },
              { concurrency: "unbounded" },
            ),
          ),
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
