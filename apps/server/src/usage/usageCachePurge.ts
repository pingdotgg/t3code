import {
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { usageProviderForDriver } from "@t3tools/shared/usageFormat";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { purgeUsageImports } from "./usageImports.ts";

import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { ANTIGRAVITY_CACHE_FILE_NAME } from "../provider/Drivers/antigravityUsageReader.ts";
import { SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";

export const SUMMARY_CACHE_FILE_NAME = "usage-summary-cache-v1.json";
export const CURSOR_CACHE_FILE_NAME = "usage-cursor-account-cache-v2.json";
export const OPENCODE_CACHE_FILE_NAME = "usage-opencode-cache-v1.json";

const decodeUnknownJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);
const encodeUnknownJson = Schema.encodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);
const encodeStringJson = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export function providerScopeTargetKey(instanceId: string): string {
  return `provider:${instanceId}`;
}

export function usageLimitSourceScopeTargetKey(sourceId: string): string {
  return `usageLimitSource:${sourceId}`;
}

export function hasEnabledAllowedManagedCodex(
  settings: Pick<ServerSettings, "providerInstances">,
): boolean {
  return Object.values(settings.providerInstances).some(
    (instance) =>
      instance.driver === "codex" &&
      instance.usageAccess === "allowed" &&
      resolveProviderInstanceEnabled(instance) &&
      typeof instance.config === "object" &&
      instance.config !== null &&
      "setupMode" in instance.config &&
      instance.config.setupMode === "managed",
  );
}

export interface RevokedUsageChanges {
  readonly revokedInstanceIds: ReadonlyArray<string>;
  readonly affectedProviders: ReadonlySet<UsageProviderKind>;
  readonly revokedDrivers: ReadonlySet<string>;
  readonly removedLimitSourceIds: ReadonlyArray<string>;
  readonly removeCodexCli: boolean;
}

export function detectRevokedUsageChanges(
  previous: Pick<ServerSettings, "providerInstances" | "usageLimitSources"> | undefined,
  next: Pick<ServerSettings, "providerInstances" | "usageLimitSources">,
): RevokedUsageChanges {
  const revokedInstanceIds: string[] = [];
  const affectedProviders = new Set<UsageProviderKind>();
  const revokedDrivers = new Set<string>();
  const seenIds = new Set<string>();

  for (const [id, nextInstance] of Object.entries(next.providerInstances)) {
    const prevInstance = previous?.providerInstances[ProviderInstanceId.make(id)];
    if (nextInstance.usageAccess === "denied" && prevInstance?.usageAccess !== "denied") {
      seenIds.add(id);
      revokedInstanceIds.push(id);
      revokedDrivers.add(nextInstance.driver);
      const provider = usageProviderForDriver(nextInstance.driver);
      if (provider !== null) affectedProviders.add(provider);
    }
  }

  if (previous !== undefined) {
    for (const [id, prevInstance] of Object.entries(previous.providerInstances)) {
      if (Object.hasOwn(next.providerInstances, id) || seenIds.has(id)) continue;
      revokedInstanceIds.push(id);
      revokedDrivers.add(prevInstance.driver);
      const provider = usageProviderForDriver(prevInstance.driver);
      if (provider !== null) affectedProviders.add(provider);
    }
  }

  const removedLimitSourceIds: string[] = [];
  if (previous !== undefined) {
    for (const sourceId of Object.keys(previous.usageLimitSources)) {
      if (!Object.hasOwn(next.usageLimitSources, sourceId)) {
        removedLimitSourceIds.push(sourceId);
      }
    }
  }

  const removeCodexCli =
    (revokedDrivers.has("codex") && !hasEnabledAllowedManagedCodex(next)) ||
    (previous !== undefined &&
      hasEnabledAllowedManagedCodex(previous) &&
      !hasEnabledAllowedManagedCodex(next));

  return {
    revokedInstanceIds,
    affectedProviders,
    revokedDrivers,
    removedLimitSourceIds,
    removeCodexCli,
  };
}

export function hasAnyRevokedUsageChanges(changes: RevokedUsageChanges): boolean {
  return (
    changes.revokedInstanceIds.length > 0 ||
    changes.removedLimitSourceIds.length > 0 ||
    changes.removeCodexCli
  );
}

export const purgeQuotaHistoryRows = Effect.fn("usageCachePurge.purgeQuotaHistoryRows")(function* (
  sql: SqlClient.SqlClient,
  scopeTargetKeys: readonly string[],
) {
  if (scopeTargetKeys.length === 0) return;
  for (const key of scopeTargetKeys) {
    const prefixLike = `${key.replace(/[!%_]/g, "!$&")}:%`;
    for (const statement of [
      sql`
        DELETE FROM usage_quota_snapshots
        WHERE scope_target_key = ${key}
           OR scope_target_key LIKE ${prefixLike} ESCAPE '!'
      `,
      sql`
        DELETE FROM usage_quota_cycles
        WHERE scope_target_key = ${key}
           OR scope_target_key LIKE ${prefixLike} ESCAPE '!'
      `,
      sql`
        DELETE FROM usage_account_epochs
        WHERE scope_target_key = ${key}
           OR scope_target_key LIKE ${prefixLike} ESCAPE '!'
      `,
    ]) {
      yield* statement.pipe(Effect.ignore);
    }
  }
});

export function collectRevokedScopeTargetKeys(changes: RevokedUsageChanges): string[] {
  const keys = [
    ...changes.revokedInstanceIds.map(providerScopeTargetKey),
    ...Array.from(changes.revokedDrivers, (driver) => `omp:${driver}`),
    ...changes.removedLimitSourceIds.map(usageLimitSourceScopeTargetKey),
  ];
  if (changes.removeCodexCli) {
    keys.push(usageLimitSourceScopeTargetKey("codex-cli"));
  }
  return keys;
}

function hasAllowedProviderInstance(
  settings: Pick<ServerSettings, "providerInstances">,
  driver: string,
): boolean {
  return Object.values(settings.providerInstances).some(
    (instance: ProviderInstanceConfig) =>
      instance.driver === driver &&
      instance.usageAccess === "allowed" &&
      resolveProviderInstanceEnabled(instance),
  );
}

function isWithinDir(path: Path.Path, filePath: string, dir: string): boolean {
  const relative = path.relative(dir, filePath);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function splitCompositeKey(key: string): readonly [string, string] | null {
  const sepIndex = key.indexOf("\0");
  if (sepIndex <= 0) return null;
  return [key.slice(0, sepIndex), key.slice(sepIndex + 1)];
}

const purgeScanCacheFileOnDisk = Effect.fn("usageCachePurge.purgeScanCacheFileOnDisk")(
  function* (input: {
    readonly stateDir: string;
    readonly affectedProviders: ReadonlySet<UsageProviderKind>;
    readonly allowedDirsByProvider?: ReadonlyMap<UsageProviderKind, ReadonlySet<string>>;
    readonly nextSettings?: Pick<ServerSettings, "providerInstances">;
  }) {
    if (input.affectedProviders.size === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scanCachePath = path.join(input.stateDir, SCAN_CACHE_FILE_NAME);
    const raw = yield* fileSystem.readFileString(scanCachePath).pipe(Effect.option);
    if (raw._tag === "None") return;
    const parsed = yield* decodeUnknownJson(raw.value).pipe(Effect.option);
    if (parsed._tag === "None" || typeof parsed.value !== "object" || parsed.value === null) {
      return;
    }
    const doc = parsed.value as Record<string, unknown>;
    const keepForProvider = (provider: UsageProviderKind, targetPath: string): boolean => {
      if (!input.affectedProviders.has(provider)) return true;
      if (input.allowedDirsByProvider !== undefined) {
        const dirs = input.allowedDirsByProvider.get(provider);
        if (dirs === undefined || dirs.size === 0) return false;
        for (const dir of dirs) {
          if (isWithinDir(path, targetPath, dir)) return true;
        }
        return false;
      }
      if (input.nextSettings !== undefined) {
        const driver =
          provider === "claude" ? "claudeAgent" : provider === "grok" ? "grok" : provider;
        return hasAllowedProviderInstance(input.nextSettings, driver);
      }
      return false;
    };

    let filesChanged = false;
    const nextDoc: Record<string, unknown> = { ...doc };
    if (typeof doc.files === "object" && doc.files !== null && !Array.isArray(doc.files)) {
      const nextFiles: Record<string, unknown> = {};
      for (const [filePath, entry] of Object.entries(doc.files as Record<string, unknown>)) {
        const provider =
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { readonly p?: unknown }).p === "string"
            ? (entry as { readonly p: UsageProviderKind }).p
            : null;
        if (provider !== null && !keepForProvider(provider, filePath)) {
          filesChanged = true;
          continue;
        }
        nextFiles[filePath] = entry;
      }
      if (filesChanged) {
        const oldModels = Array.isArray(doc.models) ? doc.models : [];
        const oldSessions = Array.isArray(doc.sessions) ? doc.sessions : [];
        const nextModels: string[] = [];
        const nextSessions: string[] = [];
        const modelRemap = new Map<number, number>();
        const sessionRemap = new Map<number, number>();
        const remapModel = (idx: unknown): unknown => {
          if (
            typeof idx !== "number" ||
            !Number.isInteger(idx) ||
            idx < 0 ||
            idx >= oldModels.length
          ) {
            return idx;
          }
          let mapped = modelRemap.get(idx);
          if (mapped === undefined) {
            mapped = nextModels.length;
            nextModels.push(String(oldModels[idx]));
            modelRemap.set(idx, mapped);
          }
          return mapped;
        };
        const remapSession = (idx: unknown): unknown => {
          if (
            typeof idx !== "number" ||
            !Number.isInteger(idx) ||
            idx < 0 ||
            idx >= oldSessions.length
          ) {
            return idx;
          }
          let mapped = sessionRemap.get(idx);
          if (mapped === undefined) {
            mapped = nextSessions.length;
            nextSessions.push(String(oldSessions[idx]));
            sessionRemap.set(idx, mapped);
          }
          return mapped;
        };
        const remapRows = (rows: unknown): unknown => {
          if (!Array.isArray(rows)) return rows;
          return rows.map((row) => {
            if (!Array.isArray(row) || row.length < 3) return row;
            const copy = [...row];
            copy[1] = remapModel(row[1]);
            copy[2] = remapSession(row[2]);
            if (row.length > 11 && typeof row[11] === "number") {
              copy[11] = remapModel(row[11]);
            }
            return copy;
          });
        };
        const compactedFiles: Record<string, unknown> = {};
        for (const [filePath, entry] of Object.entries(nextFiles)) {
          if (typeof entry === "object" && entry !== null) {
            const fileObj = entry as Record<string, unknown>;
            compactedFiles[filePath] = {
              ...fileObj,
              ...(fileObj.r !== undefined ? { r: remapRows(fileObj.r) } : {}),
              ...(fileObj.t !== undefined ? { t: remapRows(fileObj.t) } : {}),
            };
          } else {
            compactedFiles[filePath] = entry;
          }
        }
        nextDoc.files = compactedFiles;
        nextDoc.models = nextModels;
        nextDoc.sessions = nextSessions;
      }
    }
    let changed = filesChanged;
    const filterCompositeMap = (
      record: unknown,
    ): { changed: boolean; next: Record<string, unknown> } => {
      if (typeof record !== "object" || record === null || Array.isArray(record)) {
        return { changed: false, next: {} };
      }
      let localChanged = false;
      const next: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
        const parts = splitCompositeKey(key);
        if (parts !== null && !keepForProvider(parts[0] as UsageProviderKind, parts[1])) {
          localChanged = true;
          continue;
        }
        next[key] = value;
      }
      return { changed: localChanged, next };
    };
    const nextSources = filterCompositeMap(doc.sources);
    if (nextSources.changed) {
      changed = true;
      nextDoc.sources = nextSources.next;
    }
    const nextCoveredSince = filterCompositeMap(doc.coveredSince);
    if (nextCoveredSince.changed) {
      changed = true;
      nextDoc.coveredSince = nextCoveredSince.next;
    }
    if (!changed) return;
    const contents = yield* encodeUnknownJson(nextDoc).pipe(Effect.option);
    if (contents._tag === "None") return;
    yield* writeFileStringAtomically({
      filePath: scanCachePath,
      contents: contents.value,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.ignore,
    );
  },
);

export const purgeSummaryCacheFileOnDisk = Effect.fn("usageCachePurge.purgeSummaryCacheFileOnDisk")(
  function* (input: {
    readonly stateDir: string;
    readonly affectedProviders: ReadonlySet<UsageProviderKind>;
    readonly revokedInstanceIds: ReadonlyArray<string>;
  }) {
    if (input.affectedProviders.size === 0 && input.revokedInstanceIds.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const summaryCachePath = path.join(input.stateDir, SUMMARY_CACHE_FILE_NAME);
    const raw = yield* fileSystem.readFileString(summaryCachePath).pipe(Effect.option);
    if (raw._tag === "None") return;
    const parsed = yield* decodeUnknownJson(raw.value).pipe(Effect.option);
    if (
      parsed._tag === "None" ||
      typeof parsed.value !== "object" ||
      parsed.value === null ||
      !Array.isArray((parsed.value as { readonly entries?: unknown }).entries)
    ) {
      return;
    }
    const doc = parsed.value as {
      readonly entries: ReadonlyArray<{
        readonly key?: unknown;
        readonly summary?: {
          readonly buckets?: ReadonlyArray<{ readonly provider?: unknown }>;
          readonly sources?: ReadonlyArray<{
            readonly status?: unknown;
            readonly fingerprint?: { readonly provider?: unknown };
          }>;
        };
      }>;
    };
    const idJsonTokens = input.revokedInstanceIds.map((id) => encodeStringJson(id));
    const isAffectedEntry = (entry: (typeof doc.entries)[number]): boolean => {
      if (typeof entry.key === "string") {
        for (const token of idJsonTokens) {
          if (entry.key.includes(token)) return true;
        }
      }
      if (
        entry.summary?.buckets?.some(
          (bucket) =>
            typeof bucket.provider === "string" &&
            input.affectedProviders.has(bucket.provider as UsageProviderKind),
        )
      ) {
        return true;
      }
      if (
        entry.summary?.sources?.some(
          (source) =>
            source.status !== "missing" &&
            typeof source.fingerprint?.provider === "string" &&
            input.affectedProviders.has(source.fingerprint.provider as UsageProviderKind),
        )
      ) {
        return true;
      }
      return false;
    };
    const keptEntries = doc.entries.filter((entry) => !isAffectedEntry(entry));
    if (keptEntries.length === doc.entries.length) return;
    const contents = yield* encodeUnknownJson({ ...doc, entries: keptEntries }).pipe(Effect.option);
    if (contents._tag === "None") return;
    yield* writeFileStringAtomically({
      filePath: summaryCachePath,
      contents: contents.value,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.ignore,
    );
  },
);

const purgeUnusedProviderCachesOnDisk = Effect.fn(
  "usageCachePurge.purgeUnusedProviderCachesOnDisk",
)(function* (input: {
  readonly stateDir: string;
  readonly previous: Pick<ServerSettings, "providerInstances"> | undefined;
  readonly next: Pick<ServerSettings, "providerInstances">;
  readonly changes: RevokedUsageChanges;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    input.changes.revokedDrivers.has("cursor") &&
    !hasAllowedProviderInstance(input.next, "cursor")
  ) {
    yield* fileSystem.remove(path.join(input.stateDir, CURSOR_CACHE_FILE_NAME)).pipe(Effect.ignore);
  }
  if (
    input.changes.revokedDrivers.has("opencode") &&
    !hasAllowedProviderInstance(input.next, "opencode")
  ) {
    yield* fileSystem
      .remove(path.join(input.stateDir, OPENCODE_CACHE_FILE_NAME))
      .pipe(Effect.ignore);
  }
  if (input.changes.revokedDrivers.has("antigravity")) {
    const antigravityPath = path.join(input.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
    if (!hasAllowedProviderInstance(input.next, "antigravity")) {
      yield* fileSystem.remove(antigravityPath).pipe(Effect.ignore);
    } else {
      const revokedProfileDirs: string[] = [];
      for (const id of input.changes.revokedInstanceIds) {
        const brandedId = ProviderInstanceId.make(id);
        const driver =
          input.next.providerInstances[brandedId]?.driver ??
          input.previous?.providerInstances[brandedId]?.driver;
        if (driver !== "antigravity") continue;
        const directories = yield* resolveAntigravityInstanceDirectories(
          input.stateDir,
          brandedId,
        ).pipe(Effect.provide(NodeCrypto.layerDigest), Effect.provideService(Path.Path, path));
        revokedProfileDirs.push(path.join(directories.profile, "antigravity-acp"));
      }
      if (revokedProfileDirs.length > 0) {
        const raw = yield* fileSystem.readFileString(antigravityPath).pipe(Effect.option);
        if (raw._tag === "Some") {
          const parsed = yield* decodeUnknownJson(raw.value).pipe(Effect.option);
          if (
            parsed._tag === "Some" &&
            typeof parsed.value === "object" &&
            parsed.value !== null &&
            typeof (parsed.value as { readonly databases?: unknown }).databases === "object" &&
            (parsed.value as { readonly databases?: unknown }).databases !== null
          ) {
            const doc = parsed.value as {
              readonly databases: Readonly<Record<string, unknown>>;
            };
            let removed = false;
            const kept: Record<string, unknown> = {};
            for (const [dbPath, entry] of Object.entries(doc.databases)) {
              if (revokedProfileDirs.some((dir) => isWithinDir(path, dbPath, dir))) {
                removed = true;
                continue;
              }
              kept[dbPath] = entry;
            }
            if (removed) {
              if (Object.keys(kept).length === 0) {
                yield* fileSystem.remove(antigravityPath).pipe(Effect.ignore);
              } else {
                const contents = yield* encodeUnknownJson({ ...doc, databases: kept }).pipe(
                  Effect.option,
                );
                if (contents._tag === "Some") {
                  yield* writeFileStringAtomically({
                    filePath: antigravityPath,
                    contents: contents.value,
                  }).pipe(
                    Effect.provideService(FileSystem.FileSystem, fileSystem),
                    Effect.provideService(Path.Path, path),
                    Effect.ignore,
                  );
                }
              }
            }
          }
        }
      }
    }
  }
});

export const purgeDiskUsageCachesOnSettingsChange = Effect.fn(
  "usageCachePurge.purgeDiskUsageCachesOnSettingsChange",
)(function* (input: {
  readonly stateDir: string;
  readonly previous: Pick<ServerSettings, "providerInstances" | "usageLimitSources"> | undefined;
  readonly next: Pick<ServerSettings, "providerInstances" | "usageLimitSources">;
  readonly sql?: SqlClient.SqlClient;
}) {
  const changes = detectRevokedUsageChanges(input.previous, input.next);
  if (!hasAnyRevokedUsageChanges(changes)) return changes;
  yield* Effect.all(
    [
      purgeScanCacheFileOnDisk({
        stateDir: input.stateDir,
        affectedProviders: changes.affectedProviders,
        nextSettings: input.next,
      }),
      purgeSummaryCacheFileOnDisk({
        stateDir: input.stateDir,
        affectedProviders: changes.affectedProviders,
        revokedInstanceIds: changes.revokedInstanceIds,
      }),
      purgeUnusedProviderCachesOnDisk({
        stateDir: input.stateDir,
        previous: input.previous,
        next: input.next,
        changes,
      }),
      input.sql ? purgeUsageImports(input.sql, changes.affectedProviders) : Effect.void,
      input.sql
        ? purgeQuotaHistoryRows(input.sql, collectRevokedScopeTargetKeys(changes))
        : Effect.void,
    ],
    { concurrency: "unbounded" },
  );
  return changes;
});
