import {
  type EnvironmentId,
  IsoDateTime,
  type MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  SandboxOperationError,
  type SandboxSyncSessionsInput,
  type SandboxSyncSessionsResult,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { type McpInvocationScope, threadLinkFor } from "../mcp/McpInvocationContext.ts";
import {
  budgetTimelineItems,
  DEFAULT_THREAD_ITEM_MAX_CHARS,
  DEFAULT_THREAD_LIST_LIMIT,
  DEFAULT_THREAD_READ_LIMIT,
  DEFAULT_THREAD_RUN_LIMIT,
  listItemFromShell,
  sliceStoredTimelineItem,
  THREAD_READ_TRUNCATED_NOTE,
  threadDetail,
  threadRun,
  timelineItem,
} from "../mcp/threadMcpProjection.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { resolveSbxBinary } from "../sandbox/resolveSbxBinary.ts";
import { forkParked } from "../serverActivation.ts";

const SHARED_EXPORT_MAX_THREADS = 200;
const SHARED_TIMELINE_PAGE_LIMIT = 500;
const SHARED_RUN_LIMIT = 50;
const SHARED_TIMELINE_ITEM_MAX_CHARS = 200_000;
const MODE_CACHE_TTL_MS = 30_000;
const EXPORT_DEBOUNCE_DELAY = Duration.millis(500);
const SYNC_DEBOUNCE_DELAY = Duration.seconds(5);
const PERIODIC_SYNC_INTERVAL = Duration.seconds(60);

const IGNORED_DOMAIN_EVENT_TYPES = new Set([
  "thread.visited",
  "thread.visit-recorded",
  "thread.marked-unread",
]);

type SharedMode =
  | { readonly kind: "direct"; readonly dir: string }
  | { readonly kind: "mirror"; readonly dir: string; readonly binary: string }
  | { readonly kind: "disabled" };

interface SharedThreadManifestEntry {
  readonly threadId: ThreadId;
  readonly file: string;
  readonly listItem: OrchestratorMcpThreadListItem;
}

interface SharedEnvironmentManifest {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly exportedAt: IsoDateTime;
  readonly threads: ReadonlyArray<SharedThreadManifestEntry>;
}

interface SharedThreadRecord {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly exportedAt: IsoDateTime;
  readonly listItem: OrchestratorMcpThreadListItem;
  readonly detail: OrchestratorMcpThreadDetail;
  readonly recentRuns: ReadonlyArray<OrchestratorMcpThreadRun>;
  readonly totalItems: number;
  readonly hasEarlier: boolean;
  readonly activityItems: ReadonlyArray<OrchestratorMcpThreadTimelineItem>;
}

interface SharedSessionsStatus {
  readonly enabled: boolean;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: typeof TrimmedNonEmptyString.Type;
  }>;
}

export class SharedSessionStore extends Context.Service<
  SharedSessionStore,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly getStatus: () => Effect.Effect<SharedSessionsStatus>;
    readonly exportLocalNow: () => Effect.Effect<void>;
    readonly syncNow: (
      input?: SandboxSyncSessionsInput,
    ) => Effect.Effect<SandboxSyncSessionsResult, SandboxOperationError>;
    readonly listThreads: (
      scope: McpInvocationScope,
      targetEnvironmentId: EnvironmentId,
      input: OrchestratorMcpThreadListInput,
    ) => Effect.Effect<Option.Option<OrchestratorMcpThreadListResult>, OrchestratorMcpFailure>;
    readonly readThread: (
      scope: McpInvocationScope,
      targetEnvironmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure>;
    readonly findThread: (
      scope: McpInvocationScope,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure>;
  }
>()("t3/sharedSessions/SharedSessionStore") {}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.startsWith(".") &&
    !segment.includes("/") &&
    !segment.includes("\\")
  );
}

function hashHex12(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const combined = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return combined.toString(16).padStart(12, "0").slice(0, 12);
}

function randomHexToken(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function threadFilename(threadId: string): string {
  const stem =
    threadId
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "thread";
  return `${stem}-${hashHex12(threadId)}.json`;
}

function normalizeLabel(label: string | null | undefined): string | null {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isRelevantDomainEvent(event: OrchestrationV2DomainEvent): boolean {
  if (IGNORED_DOMAIN_EVENT_TYPES.has(event.type)) return false;
  return (
    event.type.startsWith("thread.") ||
    event.type.startsWith("run.") ||
    event.type.startsWith("turn-item.") ||
    event.type.startsWith("message.")
  );
}

function isValidManifest(value: unknown): value is SharedEnvironmentManifest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SharedEnvironmentManifest>;
  return (
    candidate.version === 1 &&
    typeof candidate.environmentId === "string" &&
    isSafePathSegment(candidate.environmentId) &&
    Array.isArray(candidate.threads)
  );
}

function isValidThreadRecord(value: unknown): value is SharedThreadRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SharedThreadRecord>;
  return (
    candidate.version === 1 &&
    typeof candidate.environmentId === "string" &&
    candidate.listItem !== undefined &&
    candidate.detail !== undefined &&
    Array.isArray(candidate.recentRuns) &&
    typeof candidate.totalItems === "number" &&
    Array.isArray(candidate.activityItems)
  );
}

const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isSandboxOperationError = Schema.is(SandboxOperationError);

function parseJsonRecord(text: string): unknown | null {
  return Option.getOrNull(decodeJsonUnknown(text));
}

function parseSyncJsonOutput(text: string): {
  readonly ok: boolean;
  readonly uploaded: ReadonlyArray<string>;
  readonly downloaded: ReadonlyArray<string>;
  readonly reloaded: ReadonlyArray<string>;
} | null {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const parsed = parseJsonRecord(trimmed.slice(start, end + 1));
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const stringArray = (value: unknown) =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return {
    ok: obj.ok !== false,
    uploaded: stringArray(obj.uploaded),
    downloaded: stringArray(obj.downloaded),
    reloaded: stringArray(obj.reloaded),
  };
}

function isSnoozedAt(
  item: Pick<OrchestratorMcpThreadListItem, "snoozed" | "snoozedUntil">,
  nowMs: number,
): boolean {
  if (!item.snoozed) return false;
  if (item.snoozedUntil === null) return false;
  const untilMs = Date.parse(item.snoozedUntil);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const exportSemaphore = yield* Semaphore.make(1);
  const syncSemaphore = yield* Semaphore.make(1);
  const findSbxBinary = resolveSbxBinary.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );
  const cachedModeRef = yield* Ref.make<{
    readonly mode: SharedMode;
    readonly checkedAtMs: number;
  } | null>(null);

  const runBuffered = (
    binary: string,
    args: ReadonlyArray<string>,
    cwd: string | undefined,
    timeout: Duration.Input,
  ): Effect.Effect<
    { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
    SandboxOperationError
  > =>
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(binary, [...args], {
            ...(cwd ? { cwd } : {}),
            extendEnv: true,
            forceKillAfter: "1 second",
          }),
        );
        let stdout = "";
        let stderr = "";
        const readStdout = child.stdout.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stdout += chunk;
            }),
          ),
        );
        const readStderr = child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              stderr += chunk;
            }),
          ),
        );
        const [exitCode] = yield* Effect.all([child.exitCode, readStdout, readStderr], {
          concurrency: "unbounded",
        });
        return { exitCode, stdout, stderr };
      }),
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new SandboxOperationError({
              message: `sbx command timed out: ${args.join(" ")}`,
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isSandboxOperationError(cause)
          ? cause
          : new SandboxOperationError({
              message: `Failed to execute sbx ${args.join(" ")}: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
      ),
    );

  const resolveExistingCwd = (projectCwd?: string): Effect.Effect<string | undefined> => {
    const trimmed = projectCwd?.trim();
    if (!trimmed) return Effect.undefined;
    return fs.stat(trimmed).pipe(
      Effect.map((info) => (info.type === "Directory" ? trimmed : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  };

  const probeSbxSessionsInfo = (binary: string, cwd?: string): Effect.Effect<boolean> =>
    runBuffered(binary, ["sessions", "info", "--json"], cwd, Duration.seconds(15)).pipe(
      Effect.map((res) => {
        if (res.exitCode !== 0) return false;
        const parsed = parseJsonRecord(res.stdout.trim());
        return Boolean(
          parsed &&
          typeof parsed === "object" &&
          (parsed as { enabled?: unknown }).enabled === true,
        );
      }),
      Effect.orElseSucceed(() => false),
    );

  const resolveMode = Effect.fn("SharedSessionStore.resolveMode")(function* (options?: {
    readonly forceRefresh?: boolean;
    readonly projectCwd?: string;
  }): Effect.fn.Return<SharedMode> {
    const explicitDir = config.sharedSessionsDir?.trim();
    if (explicitDir) {
      return { kind: "direct", dir: explicitDir } satisfies SharedMode;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (!options?.forceRefresh && !options?.projectCwd) {
      const cached = yield* Ref.get(cachedModeRef);
      if (cached !== null && nowMs - cached.checkedAtMs < MODE_CACHE_TTL_MS) {
        return cached.mode;
      }
    }

    const binary = yield* findSbxBinary;
    const cwd = yield* resolveExistingCwd(options?.projectCwd);
    let mode: SharedMode = { kind: "disabled" };
    if (binary !== null) {
      const enabled = yield* probeSbxSessionsInfo(binary, cwd);
      if (enabled) {
        mode = {
          kind: "mirror",
          dir: path.join(config.baseDir, "shared-sessions"),
          binary,
        };
      }
    }

    if (!options?.projectCwd) {
      yield* Ref.set(cachedModeRef, { mode, checkedAtMs: nowMs });
    }
    return mode;
  });

  const writeFileAtomic = Effect.fn("SharedSessionStore.writeFileAtomic")(function* (
    targetPath: string,
    contents: string,
  ) {
    const dir = path.dirname(targetPath);
    const base = path.basename(targetPath);
    const token = randomHexToken();
    const tmpPath = path.join(dir, `.${base}.tmp-${token}`);
    yield* fs.writeFileString(tmpPath, contents);
    yield* fs.rename(tmpPath, targetPath);
  });

  const readManifest = Effect.fn("SharedSessionStore.readManifest")(function* (
    dir: string,
    environmentId: EnvironmentId,
  ): Effect.fn.Return<SharedEnvironmentManifest | null> {
    if (!isSafePathSegment(environmentId)) return null;
    const manifestPath = path.join(dir, environmentId, "manifest.json");
    const raw = yield* fs.readFileString(manifestPath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const parsed = parseJsonRecord(raw);
    return isValidManifest(parsed) ? parsed : null;
  });

  const readThreadFile = Effect.fn("SharedSessionStore.readThreadFile")(function* (
    dir: string,
    environmentId: EnvironmentId,
    file: string,
  ): Effect.fn.Return<SharedThreadRecord | null> {
    if (!isSafePathSegment(environmentId) || !isSafePathSegment(file)) return null;
    const filePath = path.join(dir, environmentId, "threads", file);
    const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const parsed = parseJsonRecord(raw);
    return isValidThreadRecord(parsed) ? parsed : null;
  });

  const listAllManifests = Effect.fn("SharedSessionStore.listAllManifests")(function* (
    dir: string,
  ): Effect.fn.Return<ReadonlyArray<SharedEnvironmentManifest>> {
    const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const manifests = yield* Effect.forEach(
      entries.filter(isSafePathSegment).toSorted(),
      (entry) => readManifest(dir, entry as EnvironmentId),
      { concurrency: 4 },
    );
    return manifests.filter((manifest): manifest is SharedEnvironmentManifest => manifest !== null);
  });

  const exportThreadRecord = Effect.fn("SharedSessionStore.exportThreadRecord")(function* (
    descriptor: { readonly environmentId: EnvironmentId; readonly label: string | null },
    shell: OrchestrationV2ThreadShell,
    nowMs: number,
    exportedAt: IsoDateTime,
  ) {
    const input = { projectId: shell.projectId, threadId: shell.id };
    const loaded = yield* Effect.all([
      threadManagement.getProjectThreadRecords(input, ["runs", "runtimeRequests"], {
        latestRunLimit: SHARED_RUN_LIMIT,
        runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        runtimeRequestStatuses: ["pending"],
      }),
      threadManagement.getRunCount(shell.id),
      threadManagement.getTimelinePage(shell.id, {
        beforePosition: Number.POSITIVE_INFINITY,
        limit: SHARED_TIMELINE_PAGE_LIMIT,
        view: "activity",
      }),
    ]).pipe(
      Effect.asSome,
      Effect.catch((cause) =>
        Effect.logDebug("SharedSessionStore skipped thread during export", {
          threadId: shell.id,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(loaded)) return null;
    const [records, runCount, timeline] = loaded.value;

    const attemptIds = records.runs.flatMap((run) => run.activeAttemptId ?? []);
    const { providerTurns } = yield* threadManagement
      .getProjectThreadRecords(input, ["providerTurns"], {
        providerTurnAttemptIds: attemptIds,
      })
      .pipe(Effect.orElseSucceed(() => ({ providerTurns: [] as const })));

    const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
    for (const row of timeline.items) {
      if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
      const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
      ids.push(row.item.messageId);
      messageIdsByThread.set(row.sourceThreadId, ids);
    }
    const sourceMessages = yield* Effect.forEach(
      [...messageIdsByThread],
      ([sourceThreadId, messageIds]) =>
        threadManagement.getThreadRecords(sourceThreadId, ["messages"], { messageIds }).pipe(
          Effect.map((result) => [sourceThreadId, result.messages] as const),
          Effect.orElseSucceed(() => [sourceThreadId, [] as const] as const),
        ),
      { concurrency: 1 },
    );
    const messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]> =
      new Map(sourceMessages);

    const target = {
      ...records,
      providerTurns,
      contextTransfers: [],
    };
    const scope = { environmentId: descriptor.environmentId, client: undefined };
    const listItem = listItemFromShell(scope, shell, nowMs);
    const detail = threadDetail(scope, target, runCount, timeline.totalItems, shell, nowMs, true);
    const recentRuns = target.runs
      .toSorted((left, right) => right.ordinal - left.ordinal)
      .slice(0, SHARED_RUN_LIMIT)
      .map((run) => threadRun(target, run));
    const activityItems = timeline.items.map((row) =>
      timelineItem({
        row,
        maxChars: SHARED_TIMELINE_ITEM_MAX_CHARS,
        messagesByThreadId,
      }),
    );

    const record: SharedThreadRecord = {
      version: 1,
      environmentId: descriptor.environmentId,
      environmentLabel: descriptor.label,
      exportedAt,
      listItem,
      detail,
      recentRuns,
      totalItems: timeline.totalItems,
      hasEarlier: timeline.hasEarlier,
      activityItems,
    };
    return record;
  });

  const exportLocalIntoDir = (dir: string): Effect.Effect<EnvironmentId> =>
    exportSemaphore.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const descriptor = yield* serverEnvironment.getDescriptor;
          const ownEnvId = descriptor.environmentId;
          const label = normalizeLabel(descriptor.label);
          if (!isSafePathSegment(ownEnvId)) {
            return ownEnvId;
          }

          const envDir = path.join(dir, ownEnvId);
          const threadsDir = path.join(envDir, "threads");
          yield* fs.makeDirectory(threadsDir, { recursive: true });

          const projectThreads = yield* threadManagement.listProjectThreads({
            includeSubagents: true,
          });
          const snapshot =
            projectThreads.length === 0
              ? { threads: [] as ReadonlyArray<OrchestrationV2ThreadShell> }
              : yield* threadManagement.getShellSnapshot({
                  location: "active",
                  threadIds: projectThreads.map(({ id }) => id),
                });

          const activeShells = snapshot.threads
            .filter((shell) => shell.deletedAt === null)
            .toSorted((left, right) => {
              const delta =
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
              return delta !== 0 ? delta : left.id.localeCompare(right.id);
            })
            .slice(0, SHARED_EXPORT_MAX_THREADS);

          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const exportedAt = IsoDateTime.make(DateTime.formatIso(now));
          const exported = yield* Effect.forEach(
            activeShells,
            (shell) =>
              exportThreadRecord({ environmentId: ownEnvId, label }, shell, nowMs, exportedAt),
            { concurrency: 4 },
          );

          const manifestThreads: Array<SharedThreadManifestEntry> = [];
          const writtenFiles = new Set<string>();

          for (const record of exported) {
            if (record === null) continue;
            const file = threadFilename(record.listItem.threadId);
            writtenFiles.add(file);
            yield* writeFileAtomic(path.join(threadsDir, file), encodeJsonUnknown(record));
            manifestThreads.push({
              threadId: record.listItem.threadId,
              file,
              listItem: record.listItem,
            });
          }

          const existingFiles = yield* fs
            .readDirectory(threadsDir)
            .pipe(Effect.orElseSucceed(() => []));
          yield* Effect.forEach(
            existingFiles.filter(
              (entry) =>
                !entry.startsWith(".") && entry.endsWith(".json") && !writtenFiles.has(entry),
            ),
            (staleFile) => fs.remove(path.join(threadsDir, staleFile)).pipe(Effect.ignore),
            { concurrency: 4 },
          );

          const manifest: SharedEnvironmentManifest = {
            version: 1,
            environmentId: ownEnvId,
            label,
            exportedAt,
            threads: manifestThreads,
          };
          yield* writeFileAtomic(path.join(envDir, "manifest.json"), encodeJsonUnknown(manifest));
          return ownEnvId;
        }),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("SharedSessionStore.exportLocalNow failed", { cause }).pipe(
            Effect.andThen(serverEnvironment.getEnvironmentId),
          ),
        ),
      ),
    );

  const exportLocalNow = Effect.fn("SharedSessionStore.exportLocalNow")(function* () {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return;
    yield* exportLocalIntoDir(mode.dir);
  });

  const syncNow = Effect.fn("SharedSessionStore.syncNow")(function* (
    input?: SandboxSyncSessionsInput,
  ): Effect.fn.Return<SandboxSyncSessionsResult, SandboxOperationError> {
    const mode = yield* resolveMode({
      forceRefresh: true,
      ...(input?.projectCwd ? { projectCwd: input.projectCwd } : {}),
    });
    if (mode.kind === "disabled") {
      return {
        ok: false,
        enabled: false,
        uploaded: [],
        downloaded: [],
        reloaded: [],
        message: "Shared sessions are not enabled.",
      };
    }

    const ownEnvId =
      input?.pullOnly === true
        ? yield* serverEnvironment.getEnvironmentId
        : yield* exportLocalIntoDir(mode.dir);

    if (mode.kind === "direct") {
      return {
        ok: true,
        enabled: true,
        uploaded: input?.pullOnly === true ? [] : [ownEnvId],
        downloaded: [],
        reloaded: [],
        message: "Exported local sessions to shared volume.",
      };
    }

    return yield* syncSemaphore.withPermits(1)(
      Effect.gen(function* () {
        yield* fs.makeDirectory(mode.dir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new SandboxOperationError({
                message: `Failed to prepare shared sessions directory: ${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          ),
        );
        const cwd = yield* resolveExistingCwd(input?.projectCwd);
        const args = [
          "sessions",
          "sync",
          "--dir",
          mode.dir,
          "--own-env",
          ownEnvId,
          ...(input?.pushOnly === true ? ["--push-only"] : []),
          ...(input?.pullOnly === true ? ["--pull-only"] : []),
          "--json",
        ];
        const res = yield* runBuffered(mode.binary, args, cwd, Duration.seconds(120));
        if (res.exitCode !== 0) {
          const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
          return yield* new SandboxOperationError({
            message: `sbx sessions sync failed: ${detail}`,
          });
        }
        const parsed = parseSyncJsonOutput(res.stdout);
        return {
          ok: parsed?.ok ?? true,
          enabled: true,
          uploaded: parsed?.uploaded ?? [],
          downloaded: parsed?.downloaded ?? [],
          reloaded: parsed?.reloaded ?? [],
          message: "Synced shared sessions with Modal volume.",
        } satisfies SandboxSyncSessionsResult;
      }),
    );
  });

  const getStatus = Effect.fn("SharedSessionStore.getStatus")(function* () {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") {
      return { enabled: false, environments: [] } satisfies SharedSessionsStatus;
    }
    const manifests = yield* listAllManifests(mode.dir);
    return {
      enabled: true,
      environments: manifests.map((manifest) => ({
        environmentId: manifest.environmentId,
        label: TrimmedNonEmptyString.make(normalizeLabel(manifest.label) ?? manifest.environmentId),
      })),
    } satisfies SharedSessionsStatus;
  });

  const listThreads = Effect.fn("SharedSessionStore.listThreads")(function* (
    scope: McpInvocationScope,
    targetEnvironmentId: EnvironmentId,
    input: OrchestratorMcpThreadListInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadListResult>, OrchestratorMcpFailure> {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return Option.none();
    const manifest = yield* readManifest(mode.dir, targetEnvironmentId);
    if (manifest === null) return Option.none();

    const nowMs = yield* Clock.currentTimeMillis;
    const projectId = !input.allProjects && input.projectId !== undefined ? input.projectId : null;
    const statuses =
      input.statuses === undefined || input.statuses.length === 0 ? null : new Set(input.statuses);
    const titleContains = input.titleContains?.toLocaleLowerCase();

    const targetScope = { environmentId: targetEnvironmentId, client: scope.client };
    const filtered = manifest.threads
      .map((entry) => entry.listItem)
      .filter((item) => projectId === null || item.projectId === projectId)
      .filter(
        (item) => input.includeSubagents !== false || item.relationshipToParent !== "subagent",
      )
      .filter((item) => input.settled === undefined || item.settled === input.settled)
      .filter(
        (item) =>
          titleContains === undefined || item.title.toLocaleLowerCase().includes(titleContains),
      )
      .filter((item) => input.snoozed === undefined || isSnoozedAt(item, nowMs) === input.snoozed)
      .filter((item) => statuses === null || statuses.has(item.status))
      .map((item) => ({
        ...item,
        link: threadLinkFor(targetScope, item.threadId, item.title),
      }));

    const cursor = input.cursor ?? 0;
    const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
    const page = filtered.slice(cursor, cursor + limit);
    const total = filtered.length;
    const nextCursor = cursor + limit < total ? cursor + limit : null;

    return Option.some({
      projectId,
      currentThreadId: null,
      threads: page,
      nextCursor,
      total,
    } satisfies OrchestratorMcpThreadListResult);
  });

  const readThreadFromManifest = Effect.fn("SharedSessionStore.readThreadFromManifest")(function* (
    dir: string,
    scope: McpInvocationScope,
    manifest: SharedEnvironmentManifest,
    input: OrchestratorMcpThreadReadInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure> {
    const entry = manifest.threads.find((candidate) => candidate.threadId === input.threadId);
    if (!entry) return Option.none();
    const record = yield* readThreadFile(dir, manifest.environmentId, entry.file);
    if (record === null) return Option.none();

    const view = input.view ?? "messages";
    const limit = input.limit ?? DEFAULT_THREAD_READ_LIMIT;
    const runLimit = input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT;
    const maxChars = input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS;
    const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;

    const inView =
      input.itemId !== undefined
        ? record.activityItems.filter((item) => item.itemId === input.itemId)
        : view === "activity"
          ? record.activityItems
          : record.activityItems.filter(
              (item) =>
                item.type === "user_message" ||
                item.type === "assistant_message" ||
                item.type === "proposed_plan",
            );

    const after = input.afterPosition ?? -1;
    const before = input.beforePosition ?? Number.POSITIVE_INFINITY;
    const matching =
      input.itemId === undefined
        ? inView.filter((item) => item.position > after && item.position < before)
        : inView;
    const window = newestFirst
      ? matching.slice(Math.max(0, matching.length - limit))
      : matching.slice(0, limit);

    const pageStart = window[0]?.position ?? after + 1;
    const timelineHasMore = newestFirst
      ? (inView.at(-1)?.position ?? -1) >= before
      : matching.length > window.length;
    const timelineHasEarlier =
      record.hasEarlier || (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart;

    const targetScope = { environmentId: manifest.environmentId, client: scope.client };
    const firstPage =
      input.afterPosition === undefined &&
      input.itemId === undefined &&
      (input.beforePosition === undefined || input.beforePosition >= record.totalItems);
    const baseDetail: OrchestratorMcpThreadDetail = firstPage
      ? record.detail
      : (() => {
          const {
            pullRequests: _pullRequests,
            openPullRequestCount: _openPullRequestCount,
            ...rest
          } = record.detail;
          return rest;
        })();
    const thread: OrchestratorMcpThreadDetail = {
      ...baseDetail,
      link: threadLinkFor(targetScope, record.detail.threadId, record.detail.title),
    };
    const recentRuns = record.recentRuns.slice(0, runLimit);
    const textOffset = input.itemId === undefined ? 0 : (input.textOffset ?? 0);

    const { items, start } = budgetTimelineItems(
      {
        thread,
        recentRuns,
        nextPosition: null,
        hasMore: false,
        earlierPosition: null,
        note: THREAD_READ_TRUNCATED_NOTE,
      },
      window.map((storedItem) => ({
        maxChars,
        initialTitle: storedItem.title,
        build: (chars, titleOverride) =>
          sliceStoredTimelineItem({
            item: storedItem,
            maxChars: chars,
            ...(textOffset === 0 ? {} : { textOffset }),
            ...(titleOverride === undefined ? {} : { titleOverride }),
          }),
      })),
      newestFirst,
    );

    return Option.some({
      thread,
      recentRuns,
      items,
      nextPosition: items.at(-1)?.position ?? null,
      hasMore: timelineHasMore || (!newestFirst && items.length < window.length),
      earlierPosition: timelineHasEarlier || start > 0 ? (items[0]?.position ?? null) : null,
      ...(items.some((item) => item.textTruncated) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
    } satisfies OrchestratorMcpThreadReadResult);
  });

  const readThread = Effect.fn("SharedSessionStore.readThread")(function* (
    scope: McpInvocationScope,
    targetEnvironmentId: EnvironmentId,
    input: OrchestratorMcpThreadReadInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure> {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return Option.none();
    const manifest = yield* readManifest(mode.dir, targetEnvironmentId);
    if (manifest === null) return Option.none();
    return yield* readThreadFromManifest(mode.dir, scope, manifest, input);
  });

  const findThread = Effect.fn("SharedSessionStore.findThread")(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ): Effect.fn.Return<Option.Option<OrchestratorMcpThreadReadResult>, OrchestratorMcpFailure> {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return Option.none();
    const ownEnvId = yield* serverEnvironment.getEnvironmentId;
    const manifests = yield* listAllManifests(mode.dir);
    for (const manifest of manifests) {
      if (manifest.environmentId === ownEnvId) continue;
      if (!manifest.threads.some((entry) => entry.threadId === input.threadId)) continue;
      const result = yield* readThreadFromManifest(mode.dir, scope, manifest, input);
      if (Option.isSome(result)) return result;
    }
    return Option.none();
  });

  const start = Effect.fn("SharedSessionStore.start")(function* (): Effect.fn.Return<
    void,
    never,
    Scope.Scope
  > {
    const mode = yield* resolveMode();
    if (mode.kind === "disabled") return;

    yield* fs.makeDirectory(mode.dir, { recursive: true }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("SharedSessionStore failed to create directory", {
          dir: mode.dir,
          cause,
        }),
      ),
    );

    const debounce = yield* FiberMap.make<"export" | "sync">();

    yield* forkParked(exportLocalIntoDir(mode.dir).pipe(Effect.asVoid));
    if (mode.kind === "mirror") {
      yield* forkParked(
        syncNow().pipe(
          Effect.asVoid,
          Effect.catch((cause) =>
            Effect.logWarning("SharedSessionStore initial remote sync failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Effect.sleep(PERIODIC_SYNC_INTERVAL).pipe(
          Effect.andThen(
            syncNow().pipe(
              Effect.asVoid,
              Effect.catch((cause) =>
                Effect.logWarning("SharedSessionStore periodic remote sync failed", { cause }),
              ),
            ),
          ),
          Effect.forever,
        ),
      );
    }

    yield* forkParked(
      Stream.runForEach(threadManagement.streamDomainEvents, (event) => {
        if (!isRelevantDomainEvent(event)) return Effect.void;
        return FiberMap.run(
          debounce,
          "export",
          Effect.sleep(EXPORT_DEBOUNCE_DELAY).pipe(
            Effect.andThen(exportLocalIntoDir(mode.dir).pipe(Effect.asVoid)),
          ),
        ).pipe(
          Effect.andThen(
            mode.kind === "mirror"
              ? FiberMap.run(
                  debounce,
                  "sync",
                  Effect.sleep(SYNC_DEBOUNCE_DELAY).pipe(
                    Effect.andThen(
                      syncNow().pipe(
                        Effect.asVoid,
                        Effect.catch((cause) =>
                          Effect.logWarning("SharedSessionStore debounced sync failed", { cause }),
                        ),
                      ),
                    ),
                  ),
                )
              : Effect.void,
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("SharedSessionStore event listener stopped", { cause }),
        ),
      ),
    );
  });

  return SharedSessionStore.of({
    start,
    getStatus,
    exportLocalNow,
    syncNow,
    listThreads,
    readThread,
    findThread,
  });
});

export const layer: Layer.Layer<
  SharedSessionStore,
  never,
  | ServerConfig.ServerConfig
  | ServerEnvironment.ServerEnvironment
  | ThreadManagementService.ThreadManagementService
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(SharedSessionStore, make);
