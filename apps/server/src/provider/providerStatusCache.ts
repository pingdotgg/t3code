import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ServerProviderUsageLimits,
  usageLoginAccountKey,
} from "@t3tools/contracts/providerUsageLimits";
import {
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@t3tools/contracts/server";
import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";

const decodeProviderStatusCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerProviderSchema),
);

const mergeProviderModels = (
  fallbackModels: ReadonlyArray<ServerProvider["models"][number]>,
  cachedModels: ReadonlyArray<ServerProvider["models"][number]>,
): ReadonlyArray<ServerProvider["models"][number]> => {
  const fallbackSlugs = new Set(fallbackModels.map((model) => model.slug));
  // Settings already supply current custom models; cached rows could resurrect removed ones.
  return [
    ...fallbackModels,
    ...cachedModels.filter((model) => !model.isCustom && !fallbackSlugs.has(model.slug)),
  ];
};

const BUILT_IN_DRIVER_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "muse",
  "pi",
  "fx",
  "kiro",
  "acpRegistry",
];

const driverRank = (driver: string): number => {
  const index = BUILT_IN_DRIVER_ORDER.indexOf(driver);
  return index === -1 ? BUILT_IN_DRIVER_ORDER.length : index;
};

export const orderProviderSnapshots = (
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> =>
  [...providers].toSorted(
    (left, right) =>
      driverRank(left.driver) - driverRank(right.driver) ||
      left.driver.localeCompare(right.driver) ||
      (left.displayName ?? "").localeCompare(right.displayName ?? "") ||
      left.instanceId.localeCompare(right.instanceId),
  );

export const isCachedProviderCorrelated = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
}): boolean =>
  input.cachedProvider.instanceId === input.fallbackProvider.instanceId &&
  input.cachedProvider.driver === input.fallbackProvider.driver;

const conflicts = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a !== b;

export type CachedUsageOwner = Pick<
  ServerProvider,
  "driver" | "instanceId" | "enabled" | "auth" | "usageLimits"
>;

/** A filename or a shared workspace cannot prove that a reading belongs to this login. */
export function restoreProviderUsage(
  previous: CachedUsageOwner,
  live: ServerProvider,
  confirmedFingerprint?: string,
): ServerProvider["usageLimits"] {
  const saved = previous.usageLimits;
  const current = live.usageLimits;
  // A new inventory or an explicit refusal to report limits supersedes the cache.
  if (
    current &&
    (current.source !== saved?.source ||
      (current.unavailable ? current.unavailable.reason !== "probeFailed" : !current.streamOnly))
  )
    return undefined;
  if (
    !saved ||
    saved.unavailable?.reason === "unsupported" ||
    !previous.enabled ||
    !live.enabled ||
    previous.driver !== live.driver ||
    previous.instanceId !== live.instanceId ||
    previous.auth.status !== "authenticated" ||
    live.auth.status === "unauthenticated" ||
    conflicts(previous.auth.profileId, live.auth.profileId) ||
    conflicts(previous.auth.workspaceId, live.auth.workspaceId) ||
    conflicts(previous.auth.type, live.auth.type) ||
    conflicts(previous.auth.endpoint, live.auth.endpoint) ||
    conflicts(previous.auth.email?.toLowerCase(), live.auth.email?.toLowerCase()) ||
    (saved.accountKey !== undefined && saved.accountKey !== current?.accountKey) ||
    (saved.credentialFingerprint !== undefined &&
      saved.credentialFingerprint !== (current?.credentialFingerprint ?? confirmedFingerprint)) ||
    conflicts(saved.plan, current?.plan)
  )
    return undefined;

  const login = usageLoginAccountKey(live.driver, current);
  const fingerprint = saved.credentialFingerprint;
  const confirmed = fingerprint !== undefined && fingerprint === confirmedFingerprint;
  const observed =
    live.auth.status === "authenticated" &&
    ((login !== undefined && login === saved.accountKey) ||
      (fingerprint !== undefined && fingerprint === current?.credentialFingerprint));
  if (!confirmed && !observed) return undefined;

  // Restore measurements and denials only. A cached balance, grant or permission to run
  // could otherwise override the active login's exhausted quota.
  const telemetry: ServerProviderUsageLimits = {
    ...Struct.pick(saved, [
      "checkedAt",
      "accountReadAt",
      "source",
      "windows",
      "streamOnly",
      "credentialFingerprint",
      "accountKey",
      "plan",
      "overage",
      "overageObservedAt",
    ]),
    ...(saved.usageAllowed === false ? { usageAllowed: false } : {}),
    ...(saved.unavailable ? { unavailable: { reason: saved.unavailable.reason } } : {}),
  };
  if (!current) return telemetry;
  return mergeUsageTelemetry(telemetry, current);
}

function mergeUsageTelemetry(
  telemetry: ServerProviderUsageLimits,
  current: ServerProviderUsageLimits,
): ServerProviderUsageLimits | undefined {
  // The provider process has no pre-restart state. Its first sparse updates can omit
  // a weekly limit for hours after the session limit starts changing again.
  const withOverage = current.overage
    ? applyUsageLimitsUpdate({
        previous: telemetry,
        checkedAt: current.overageObservedAt ?? current.checkedAt,
        update: { windows: [], overage: current.overage },
      })
    : telemetry;
  const merged = current.unavailable
    ? resolveUsageLimitsAfterProbe({ published: withOverage, probed: current })
    : applyUsageLimitsUpdate({
        previous: withOverage,
        checkedAt: current.checkedAt,
        update: { windows: current.windows, available: true },
      });
  if (!merged) return undefined;
  const { unavailable: _failed, ...live } = current;
  return {
    ...live,
    ...merged,
    ...(current.usageAllowed !== undefined ? { usageAllowed: current.usageAllowed } : {}),
  };
}

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
  readonly confirmedFingerprint?: string | undefined;
}): ServerProvider => {
  if (!isCachedProviderCorrelated(input)) {
    return input.fallbackProvider;
  }

  if (
    !input.fallbackProvider.enabled ||
    input.cachedProvider.enabled !== input.fallbackProvider.enabled
  ) {
    return input.fallbackProvider;
  }

  const { message: _fallbackMessage, ...fallbackWithoutMessage } = input.fallbackProvider;
  const { funding: _cachedFunding, fundingScope: _scope, ...auth } = input.cachedProvider.auth;
  const usageLimits = restoreProviderUsage(
    input.cachedProvider,
    input.fallbackProvider,
    input.confirmedFingerprint,
  );
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    ...(usageLimits ? { usageLimits } : {}),
    models: mergeProviderModels(input.fallbackProvider.models, input.cachedProvider.models).map(
      ({ funding: _funding, ...model }) => model,
    ),
    installed: input.cachedProvider.installed,
    version: input.cachedProvider.version,
    status: input.cachedProvider.status,
    auth,
    checkedAt: input.cachedProvider.checkedAt,
    slashCommands: input.cachedProvider.slashCommands,
    skills: input.cachedProvider.skills,
  };

  return input.cachedProvider.message
    ? { ...hydratedProvider, message: input.cachedProvider.message }
    : hydratedProvider;
};

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, `${input.instanceId}.json`);
  },
);

export const readProviderStatusCache = Effect.fn("providerStatusCache.readProviderStatusCache")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return undefined;
    }

    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return yield* decodeProviderStatusCache(trimmed).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logWarning("failed to parse provider status cache, ignoring", {
            path: filePath,
            errorTag: causeErrorTag(cause),
          }).pipe(Effect.as(undefined)),
        onSuccess: Effect.succeed,
      }),
    );
  },
);

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
}) => {
  const { updateState: _updateState, ...cacheableProvider } = input.provider;
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(cacheableProvider, null, 2)}\n`,
  });
};
