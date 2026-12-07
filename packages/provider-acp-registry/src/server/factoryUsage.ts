import { UsageReadError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { AcpRegistrySettings } from "../settings.ts";

const FactoryTokenUsage = Schema.Struct({
  inputTokens: Schema.optional(Schema.Unknown),
  outputTokens: Schema.optional(Schema.Unknown),
  cacheReadTokens: Schema.optional(Schema.Unknown),
  cacheCreationTokens: Schema.optional(Schema.Unknown),
  thinkingTokens: Schema.optional(Schema.Unknown),
});
const FactorySessionSettings = Schema.Struct({
  model: Schema.optional(Schema.String),
  providerLockTimestamp: Schema.optional(Schema.String),
  callingSessionId: Schema.optional(Schema.String),
  subagent: Schema.optional(Schema.Unknown),
  tokenUsage: Schema.optional(FactoryTokenUsage),
});
const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(FactorySessionSettings));

export const isFactoryDroidInstance = (config: AcpRegistrySettings | undefined): boolean => {
  if (config === undefined) return false;
  if (config.agentId === "factory-droid") return true;
  return (
    config.source === "local" &&
    /^(?:factory-)?droid(\.exe|\.cmd)?$/i.test(config.commandPath.split(/[\\/]/).pop() ?? "")
  );
};

const collectSettingsFiles = Effect.fn("factoryUsageReader.collectSettingsFiles")(function* (
  directory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: string[] = [];
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const names = yield* fileSystem.readDirectory(current).pipe(Effect.orElseSucceed(() => []));
    for (const name of names) {
      const candidate = path.join(current, name);
      const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      if (info.value.type === "Directory") {
        pending.push(candidate);
        continue;
      }
      if (info.value.type === "File" && name.endsWith(".settings.json")) files.push(candidate);
    }
  }
  return files;
});

function sessionIdFromPath(filePath: string, path: Path.Path): string {
  const name = path.basename(filePath);
  return name.endsWith(".settings.json") ? name.slice(0, -".settings.json".length) : name;
}

const readFactoryRecord = Effect.fn("factoryUsageReader.readFactoryRecord")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.option);
  if (Option.isNone(raw)) return { malformed: true as const };
  const decoded = decodeSettings(raw.value);
  if (Option.isNone(decoded)) return { malformed: true as const };
  const settings = decoded.value;
  if (settings.callingSessionId !== undefined || settings.subagent !== undefined) {
    return { record: undefined };
  }
  const usage = settings.tokenUsage;
  if (usage === undefined) return { record: undefined };
  const reasoningTokens = tokenCount(usage.thinkingTokens);
  const totals = {
    uncachedInputTokens: tokenCount(usage.inputTokens),
    cachedInputTokens: tokenCount(usage.cacheReadTokens),
    cacheCreationTokens: tokenCount(usage.cacheCreationTokens),
    outputTokens: tokenCount(usage.outputTokens) + reasoningTokens,
    reasoningTokens,
  };
  if (totalTokens(totals) === 0) return { record: undefined };
  const info = yield* fileSystem.stat(filePath).pipe(Effect.option);
  const timestampMs =
    parseTimestampMs(settings.providerLockTimestamp) ??
    (Option.isNone(info) ? undefined : Option.getOrUndefined(info.value.mtime)?.getTime());
  if (timestampMs === undefined) return { record: undefined };
  const sessionId = sessionIdFromPath(filePath, path);
  const record: UsageRecord = {
    provider: "factory",
    timestampMs,
    model: settings.model?.trim() || "factory-unknown",
    sessionId,
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: `factory:${sessionId}`,
  };
  return { record };
});

function resolveFactorySessionsDir(
  environment: NodeJS.ProcessEnv,
  home: string,
  path: Path.Path,
): string {
  const configured = environment["FACTORY_HOME"];
  const root = configured ? expandHomePath(configured, home) : path.join(home, ".factory");
  return path.join(root, "sessions");
}

export type FactoryUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const factoryUsageReader: ProviderUsageReader<AcpRegistrySettings, FactoryUsageReaderEnv> = {
  kind: "scan",
  provider: "factory",
  includeInstance: isFactoryDroidInstance,
  scan: Effect.fn("factoryUsageReader.scan")(
    function* ({ instances, windowStartMs }) {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* HostProcess.HomeDirectory;
      const directories = new Set<string>();
      for (const { config, environment } of instances) {
        if (!isFactoryDroidInstance(config)) continue;
        const sessions = resolveFactorySessionsDir(environment, home, path);
        directories.add(
          yield* fileSystem.realPath(sessions).pipe(Effect.orElseSucceed(() => sessions)),
        );
      }

      return yield* Effect.forEach(directories, (dir) =>
        Effect.gen(function* () {
          if (!(yield* fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false)))) {
            return { dir, files: null, status: "missing" as const };
          }
          const info = yield* fileSystem.stat(dir).pipe(Effect.option);
          if (Option.isNone(info) || info.value.type !== "Directory") {
            return { dir, files: null, status: "missing" as const };
          }
          const settingsFiles = (yield* collectSettingsFiles(dir)).toSorted();
          const files: Array<{ path: string; records: UsageRecord[] }> = [];
          let malformed = 0;
          for (const filePath of settingsFiles) {
            const parsed = yield* readFactoryRecord(filePath);
            if ("malformed" in parsed) {
              malformed += 1;
              continue;
            }
            const records =
              parsed.record === undefined || parsed.record.timestampMs < windowStartMs
                ? []
                : [parsed.record];
            files.push({ path: filePath, records });
          }
          return {
            dir,
            files,
            status: malformed > 0 ? ("partial" as const) : ("ok" as const),
            ...(malformed > 0 ? { message: "Some Factory Droid history could not be read." } : {}),
          };
        }),
      );
    },
    Effect.mapError(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Factory Droid history could not be read.",
          cause,
        }),
    ),
  ),
};
