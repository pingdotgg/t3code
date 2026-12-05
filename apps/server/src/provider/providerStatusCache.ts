import {
  type ProviderInstanceId,
  type ServerProvider,
  ServerProvider as ServerProviderSchema,
} from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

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
  "opencode",
  "antigravity",
  "fx",
  "kiro",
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

export const hydrateCachedProvider = (input: {
  readonly cachedProvider: ServerProvider;
  readonly fallbackProvider: ServerProvider;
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
  const hydratedProvider: ServerProvider = {
    ...fallbackWithoutMessage,
    models: mergeProviderModels(input.fallbackProvider.models, input.cachedProvider.models),
    installed: input.cachedProvider.installed,
    version: input.cachedProvider.version,
    status: input.cachedProvider.status,
    auth: input.cachedProvider.auth,
    checkedAt: input.cachedProvider.checkedAt,
    slashCommands: input.cachedProvider.slashCommands,
    skills: input.cachedProvider.skills,
  };

  return input.cachedProvider.message
    ? { ...hydratedProvider, message: input.cachedProvider.message }
    : hydratedProvider;
};

function providerStatusCacheFileName(instanceId: ProviderInstanceId): string {
  // Encode uppercase bit positions so case-only IDs never share a file on case-insensitive volumes.
  let upperBits = 0n;
  for (let index = 0; index < instanceId.length; index++) {
    const code = instanceId.charCodeAt(index);
    if (code >= 65 && code <= 90) {
      upperBits |= 1n << BigInt(index);
    }
  }
  return upperBits === 0n
    ? `${instanceId}.json`
    : `${instanceId.toLowerCase()}.${upperBits.toString(16)}.json`;
}

/** Require matching instanceId and driver before hydration; filenames alone cannot authorize routing. */
export const resolveProviderStatusCachePath = Effect.fn("resolveProviderStatusCachePath")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(input.cacheDir, providerStatusCacheFileName(input.instanceId));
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

export const readProviderStatusCacheForInstance = Effect.fn(
  "providerStatusCache.readProviderStatusCacheForInstance",
)(function* (input: {
  readonly cacheDir: string;
  readonly instanceId: ProviderInstanceId;
}): Effect.fn.Return<
  {
    readonly filePath: string;
    readonly cachedProvider: ServerProvider | undefined;
    readonly fromLegacyPath: boolean;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const canonicalPath = yield* resolveProviderStatusCachePath(input);
  const canonicalCached = yield* readProviderStatusCache(canonicalPath);
  if (canonicalCached !== undefined) {
    return { filePath: canonicalPath, cachedProvider: canonicalCached, fromLegacyPath: false };
  }
  const legacyPath = path.join(input.cacheDir, `${input.instanceId}.json`);
  if (legacyPath === canonicalPath) {
    return { filePath: canonicalPath, cachedProvider: undefined, fromLegacyPath: false };
  }
  const legacyCached = yield* readProviderStatusCache(legacyPath);
  return {
    filePath: legacyCached === undefined ? canonicalPath : legacyPath,
    cachedProvider: legacyCached,
    fromLegacyPath: legacyCached !== undefined,
  };
});

export const toPersistedProviderStatus = (provider: ServerProvider): ServerProvider => {
  const {
    usageLimits: _usageLimits,
    workspaceSnapshots: _workspaceSnapshots,
    workspaceRescannedAt: _workspaceRescannedAt,
    updateState: _updateState,
    ...persisted
  } = provider;
  return persisted;
};

export const writeProviderStatusCache = (input: {
  readonly filePath: string;
  readonly provider: ServerProvider;
}) => {
  const cacheableProvider = toPersistedProviderStatus(input.provider);
  return writeFileStringAtomically({
    filePath: input.filePath,
    contents: `${JSON.stringify(cacheableProvider, null, 2)}\n`,
  });
};
