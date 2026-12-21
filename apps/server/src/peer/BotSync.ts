import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  BOT_SQLITE_PATH,
  BOT_SYNC_CANDIDATES_ROUTE,
  BOT_SYNC_FAILOVER_ROUTE,
  BOT_SYNC_PAIR_ROUTE,
  BOT_SYNC_PEER_WORK_ROUTE,
  BOT_SYNC_ROUTE,
  BOT_SYNC_STATUS_ROUTE,
  BOT_SYNC_SYNC_NOW_ROUTE,
  BOT_SYNC_UNPAIR_ROUTE,
  BotSyncCandidatesResult,
  BotSyncFailoverInput,
  BotSyncPairInput,
  BotSyncPeerWorkResponse,
  BotSyncRequest,
  BotSyncResult,
  BotSyncStatus,
  CommandId,
  DEFAULT_MODEL,
  EnvironmentId,
  PeerLinkError,
  ProviderInstanceId,
  botThreadId,
  type AuthEnvironmentScope,
  type BotHaSummary,
  type BotMessage,
  type BotProposal,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { parse, type ParseError } from "jsonc-parser";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as Negotiation from "./BotNegotiation.ts";
import * as Documents from "./botDocuments.ts";
import * as Failover from "./botFailover.ts";
import * as GitSync from "./botGitSync.ts";
import * as ScheduledSync from "./botScheduledSync.ts";
import * as SqliteSnapshot from "./botSqliteSnapshot.ts";
import * as WorkSync from "./botWorkSync.ts";

const budget = 8 * 1024 * 1024;
const FULL_SYNC_INTERVAL_MS = 30_000;
const PAIR_NONCE_TTL_MS = 30_000;

const Policy = Schema.Struct({
  folder: Schema.String,
  outbound: Schema.Array(EnvironmentId),
  inbound: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, sessionId: Schema.String })),
  preferredPrimary: Schema.optionalKey(EnvironmentId),
  autoFailover: Schema.optionalKey(Schema.Boolean),
  autoFailback: Schema.optionalKey(Schema.Boolean),
  failoverTimeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 3600 })),
  ),
  heartbeatIntervalSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 })),
  ),
  gitAutoPush: Schema.optionalKey(Schema.Boolean),
  gitPushIntervalSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86_400 })),
  ),
});
type Policy = typeof Policy.Type;

export class Refused extends Schema.TaggedError<Refused>()("BotSyncRefused", {
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {}

export class BotSync extends Context.Service<
  BotSync,
  {
    readonly accept: (
      caller: EnvironmentAuth.McpClientSession,
      request: BotSyncRequest,
    ) => Effect.Effect<BotSyncResult, Refused>;
    readonly getStatus: () => Effect.Effect<BotSyncStatus, Refused>;
    readonly getPeerWork: () => Effect.Effect<BotSyncPeerWorkResponse, Refused>;
    readonly listCandidates: () => Effect.Effect<BotSyncCandidatesResult, Refused>;
    readonly pair: (input: BotSyncPairInput) => Effect.Effect<BotSyncStatus, Refused>;
    readonly unpair: () => Effect.Effect<BotSyncStatus, Refused>;
    readonly failover: (input: BotSyncFailoverInput) => Effect.Effect<BotSyncStatus, Refused>;
    readonly syncNow: () => Effect.Effect<BotSyncStatus, Refused>;
    readonly runMonitorTick: () => Effect.Effect<void>;
  }
>()("t3/peer/BotSync") {}

const decodePolicy = Schema.decodeUnknownEffect(Policy);
const encodePolicy = Schema.encodeEffect(Schema.fromJsonString(Policy));
const decodeRequest = Schema.decodeUnknownEffect(BotSyncRequest);
const decodeResponse = Schema.decodeUnknownEffect(BotSyncResult);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(BotSyncRequest));
const encodeResponse = Schema.encodeEffect(Schema.fromJsonString(BotSyncResult));
const encodeStatus = Schema.encodeEffect(Schema.fromJsonString(BotSyncStatus));
const encodePeerWork = Schema.encodeEffect(Schema.fromJsonString(BotSyncPeerWorkResponse));
const encodeCandidates = Schema.encodeEffect(Schema.fromJsonString(BotSyncCandidatesResult));
const decodePairInput = Schema.decodeUnknownEffect(BotSyncPairInput);
const decodeFailoverInput = Schema.decodeUnknownEffect(BotSyncFailoverInput);

const isLinkError = Schema.is(PeerLinkError);
const isRefused = Schema.is(Refused);
const refused = (cause: unknown): Refused => (isRefused(cause) ? cause : new Refused({ cause }));

const failureKind = (error: unknown): string => {
  if (isLinkError(error)) return error.reason;
  if (isRefused(error)) {
    if (typeof error.cause === "number") return "HTTP " + error.cause;
    if (typeof error.cause === "string") return error.cause;
    if (error.cause !== undefined) return failureKind(error.cause);
    return "not approved or folder unavailable";
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string"
  ) {
    return error._tag;
  }
  if (error instanceof Error) return error.name;
  return "sync failed";
};

// Shares the enclosing BotSync.post or BotSync.postToPeer span.
const readPeerErrorCause = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  if (response.status === 409) return 409;
  const body = yield* response.json.pipe(Effect.orElseSucceed(() => null));
  const detail =
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string" &&
    body.error.length > 0
      ? body.error.slice(0, 200)
      : null;
  return detail !== null && detail !== `HTTP ${response.status}`
    ? `HTTP ${response.status}: ${detail}`
    : response.status;
});

const ensureBotThread = Effect.fn("BotSync.ensureThread")(function* (input: {
  readonly id: EnvironmentId;
  readonly botFolder: Effect.Effect<Option.Option<string>>;
  readonly store: ProjectionStore.ProjectionStoreV2["Service"];
  readonly folders: ManagedProjectFolders.ManagedProjectFolders["Service"];
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
}) {
  const threadId = botThreadId(input.id);
  const existing = yield* input.store.getThreadShell(threadId);
  if (existing !== null) {
    if (existing.deletedAt === null) return;
    return yield* new Refused({ cause: "bot thread is deleted" });
  }
  const { projectId } = yield* input.folders.ensureScratchProject;
  const current = yield* input.settings.getSettings;
  const root = yield* input.botFolder;
  if (Option.isNone(root)) return yield* new Refused({ cause: "bot folder unavailable" });
  yield* input.threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`bot-sync:create:${input.id}`),
    threadId,
    projectId,
    title: "Bot",
    modelSelection: current.defaultModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: DEFAULT_MODEL,
    },
    runtimeMode: current.defaultRuntimeMode,
    interactionMode: "default",
    worktreePath: root.value,
    branch: null,
    createdBy: "user",
    creationSource: "server",
  });
}, Effect.mapError(refused));

const fileOperation = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: refused });

const page = (messages: readonly BotMessage[], known: readonly string[]) => {
  const seen = new Set(known);
  const pending: BotMessage[] = [];
  let bytes = 0;
  for (const message of messages) {
    if (seen.has(message.key)) continue;
    bytes += Buffer.byteLength(JSON.stringify(message));
    if (bytes > budget / 3 && pending.length > 0) break;
    pending.push(message);
  }
  return pending;
};

function peerOfPolicy(policy: Policy): EnvironmentId | null {
  return policy.outbound[0] ?? policy.inbound[0]?.environmentId ?? null;
}

function explicitPreferredPrimary(
  localId: EnvironmentId,
  peerId: EnvironmentId,
  policy: Policy,
): EnvironmentId | null {
  if (policy.preferredPrimary === localId || policy.preferredPrimary === peerId) {
    return policy.preferredPrimary;
  }
  return null;
}

function formatJsonPretty(rawJson: string): string {
  try {
    return JSON.stringify(JSON.parse(rawJson), null, 2) + "\n";
  } catch {
    return rawJson;
  }
}

export const makeReplica = Effect.fn("BotSync.makeReplica")(function* (input: {
  id: EnvironmentId;
  dir: string;
  root: string;
  label?: string | null;
  ensureThread: Effect.Effect<void, Refused>;
  negotiate: Negotiation.Negotiate;
  isPrimary?: boolean;
  reconcileMode?: Documents.ReconcileMode;
  schedulesPaused?: boolean;
}) {
  const { id, dir, root } = input;
  const localLabel = input.label ?? null;
  const isPrimary = input.isPrimary ?? true;
  const reconcileMode = input.reconcileMode ?? "three-way";
  const schedulesPaused = input.schedulesPaused ?? false;
  const threadId = botThreadId(id);
  const negotiation = yield* Negotiation.make(dir, id, input.negotiate);
  const folderId = Documents.digest(root);
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const commands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const replicaScheduled = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const replicaFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const replicaSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const replicaUsage = yield* Effect.serviceOption(UsageService.UsageService);

  const provideReplicaCore = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ProjectionStore.ProjectionStoreV2 | FileSystem.FileSystem | Path.Path
    >,
  ): Effect.Effect<A, E> => {
    let out: Effect.Effect<A, E> = effect.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, store),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (Option.isSome(replicaScheduled)) {
      out = out.pipe(
        Effect.provideService(ScheduledTaskService.ScheduledTaskService, replicaScheduled.value),
      );
    }
    if (Option.isSome(replicaFolders)) {
      out = out.pipe(
        Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, replicaFolders.value),
      );
    }
    if (Option.isSome(replicaSql)) {
      out = out.pipe(Effect.provideService(SqlClient.SqlClient, replicaSql.value));
    }
    if (Option.isSome(replicaUsage)) {
      out = out.pipe(Effect.provideService(UsageService.UsageService, replicaUsage.value));
    }
    return out;
  };

  const isBusy = Effect.fn("BotSync.isBusy")(function* () {
    const shell = yield* store.getThreadShell(threadId);
    return shell !== null && shell.activeRunId !== null;
  });

  const checkFolder = Effect.fn("BotSync.checkFolder")(function* () {
    const shell = yield* store.getThreadShell(threadId);
    if (!shell) return false;
    if (shell.deletedAt !== null || shell.worktreePath !== root) {
      return yield* new Refused({ cause: "bot thread deleted or worktree mismatch" });
    }
    return true;
  });

  const idle = Effect.fn("BotSync.idle")(function* () {
    const shell = yield* store.getThreadShell(threadId);
    if (!shell) return false;
    if (shell.activeRunId !== null) return yield* new Refused({ cause: 409 });
    if (shell.deletedAt !== null || shell.worktreePath !== root) {
      return yield* new Refused({ cause: "bot thread deleted or worktree mismatch" });
    }
    return true;
  });

  const readMessages = Effect.fn("BotSync.messages")(function* (requireIdle: boolean) {
    const present = requireIdle ? yield* idle() : yield* checkFolder();
    if (!present) return [];
    const { turnItems, runs } = yield* store.getThreadRecords(threadId, ["turnItems", "runs"], {
      turnItemTypes: ["user_message", "assistant_message"],
    });
    const excluded = new Set(
      runs
        .filter(
          (run) =>
            run.status !== "completed" && run.status !== "interrupted" && run.status !== "failed",
        )
        .map((run) => run.id),
    );
    for (const item of turnItems) {
      if (
        item.type === "user_message" &&
        item.runId &&
        (item.scheduledTaskId || item.createdBy !== "user")
      ) {
        excluded.add(item.runId);
      }
    }
    return turnItems.flatMap((item): BotMessage[] => {
      if (
        (item.type !== "user_message" && item.type !== "assistant_message") ||
        item.status !== "completed" ||
        (item.runId && excluded.has(item.runId)) ||
        (item.type === "assistant_message" &&
          (item.streaming || /(?:%3A|:)thinking(?:%3A|:)/i.test(item.id))) ||
        !item.text ||
        Documents.sensitive(item.text)
      ) {
        return [];
      }
      const role = item.type === "user_message" ? "user" : "assistant";
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      const sourceId = item.messageId.startsWith(threadId + ":")
        ? item.messageId.slice(threadId.length + 1)
        : item.messageId;
      const key = item.id.startsWith("bot-sync:")
        ? item.id.slice(-64)
        : Documents.digest(JSON.stringify([sourceId, role, createdAt, item.text]));
      return [
        {
          key,
          role,
          createdAt,
          text: item.text,
          ...(item.id.startsWith("bot-sync:handoff:") ? { handoff: true as const } : {}),
        },
      ];
    });
  });

  const append = Effect.fn("BotSync.append")(function* (
    from: EnvironmentId,
    rows: readonly BotMessage[],
  ) {
    if (!rows.length) return;
    if (
      rows.some(
        (row) =>
          Documents.sensitive(row.text) || !row.text || Option.isNone(DateTime.make(row.createdAt)),
      )
    ) {
      return yield* new Refused({ status: 400, cause: "invalid or sensitive message" });
    }
    if (!(yield* store.getThreadShell(threadId))) yield* input.ensureThread;
    yield* commands.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = new Set((yield* readMessages(false)).map((row) => row.key));
        const events = rows.flatMap((message, index) => {
          if (existing.has(message.key)) return [];
          existing.add(message.key);
          return importedMessageEvents({
            prefix: `bot-sync:${message.handoff ? "handoff:" : ""}${botThreadId(from)}`,
            threadId,
            index,
            stableKey: message.key,
            message,
          });
        });
        if (events.length) yield* sink.write({ events });
      }),
    );
  });

  const receive = Effect.fn("BotSync.receive")(function* (
    request: Extract<BotSyncRequest, { type: "compare" | "apply" | "review" }>,
    ha?: BotHaSummary,
  ): Effect.fn.Return<BotSyncResult, Error> {
    if (request.to !== id || request.from === id) {
      return yield* new Refused({ status: 403, cause: "peer identity mismatch" });
    }
    const address = { from: id, to: request.from, folderId };
    const empty: BotSyncResult = {
      ...address,
      known: [],
      messages: [],
      files: [],
      blocked: [],
      ...(ha ? { ha } : {}),
    };

    if (request.type === "review") {
      const { from, key, round, proposal } = request;
      if (request.folderId !== folderId || (proposal && !Negotiation.safeProposal(proposal))) {
        return yield* new Refused();
      }
      const rows = yield* readMessages(true);
      const completed = rows.find((row) => row.handoff && row.key === key);
      if (completed) return { ...empty, messages: [completed] };
      const branch = (yield* negotiation.pending(from))[0];
      const known = new Set(rows.map((row) => row.key));
      if (
        !branch ||
        branch.key !== key ||
        ![...branch.source, ...branch.target].every((k) => known.has(k))
      ) {
        return yield* new Refused();
      }
      const last = round > 1 ? yield* negotiation.cached(key, round - 1) : undefined;
      if ((round > 1 && (!last || last.accept)) || (proposal?.accept && !last)) {
        return yield* new Refused();
      }
      const review =
        proposal && !proposal.accept
          ? yield* negotiation.decide({
              source: from,
              target: id,
              branch,
              rows,
              round,
              previous: proposal,
            })
          : null;
      if (review && !review.accept && round < 3) return { ...empty, counter: review };
      const agreed = proposal?.accept ? last : review?.accept ? proposal : null;
      const result = Negotiation.handoff(branch, yield* DateTime.now, agreed ?? null, [
        proposal?.question ?? "",
        review?.question ?? "",
        last?.question ?? "",
      ]);
      yield* append(from, [result]);
      return { ...empty, messages: [result] };
    }

    if (request.type === "apply") {
      if (request.folderId !== folderId) {
        return yield* new Refused({ cause: "bot folder mismatch" });
      }
      yield* append(request.from, request.messages);
      if (request.changes.length > 0 || request.sqlite !== undefined) {
        yield* commands.withLock(
          threadId,
          idle().pipe(
            Effect.andThen(
              fileOperation(async () => {
                if (request.changes.length > 0) {
                  await Documents.apply(root, dir, request.changes);
                }
                if (request.sqlite !== undefined && request.sqlite !== null) {
                  await SqliteSnapshot.restoreSqliteSnapshot(
                    root,
                    dir,
                    request.sqlite,
                    request.sqliteExpectedHash === undefined
                      ? undefined
                      : {
                          expectedHash: request.sqliteExpectedHash,
                          ...(reconcileMode === "three-way" ? { backupPrefix: "diverged" } : {}),
                        },
                  );
                }
              }),
            ),
          ),
        );
      }
      if (request.scheduledTasks && request.scheduledTasks.length > 0) {
        yield* provideReplicaCore(
          ScheduledSync.applyBotScheduledTasks({
            id,
            stateDir: dir,
            entries: request.scheduledTasks,
            activateEnabled: isPrimary,
            ensureThread: input.ensureThread,
          }),
        );
      }
      if (request.workSnapshot !== undefined && request.workSnapshot !== null) {
        yield* provideReplicaCore(
          WorkSync.savePeerWorkSnapshot(dir, request.from, request.workSnapshot),
        ).pipe(Effect.ignoreCause);
      }
      return empty;
    }

    // Read-only compare can serve snapshots from a busy primary; standby recipients stay idle.
    const rows = yield* readMessages(!isPrimary);
    const branch = yield* negotiation.observe(request.from, request.known, rows);
    const { files, blocked } = yield* fileOperation(() => Documents.scan(root));
    const localSqliteDigest = yield* fileOperation(() =>
      SqliteSnapshot.snapshotSqlite(root, dir, { includePayload: false }),
    );
    const sqliteNeedsPayload =
      localSqliteDigest !== null && localSqliteDigest.hash !== (request.sqliteHash ?? null);
    const sqlite =
      localSqliteDigest === null
        ? null
        : sqliteNeedsPayload
          ? yield* fileOperation(() =>
              SqliteSnapshot.snapshotSqlite(root, dir, { includePayload: true }),
            )
          : localSqliteDigest;
    const scheduledTasks = yield* provideReplicaCore(
      ScheduledSync.exportBotScheduledTasks({
        id,
        stateDir: dir,
        isPrimary,
        preserveDesiredEnabled: schedulesPaused,
      }),
    );
    const { pendingRuns, activeRunNotice } = yield* provideReplicaCore(
      ScheduledSync.readBotPendingRuns(id),
    );
    const localWork = yield* provideReplicaCore(
      WorkSync.exportLocalBotWorkSnapshot({ id, label: localLabel }),
    ).pipe(Effect.orElseSucceed(() => null));
    const storedPeerWorkHash = yield* provideReplicaCore(
      WorkSync.getPeerWorkHash(dir, request.from),
    ).pipe(Effect.orElseSucceed(() => null));
    const workSnapshotChanged =
      localWork !== null && localWork.contentHash !== (request.workSnapshotHash ?? null);
    const hashes = new Map(request.files.map((file) => [file.path, file.hash]));
    let remaining = budget / 2;
    if (sqlite?.gzipBase64) {
      remaining = Math.max(0, remaining - Buffer.byteLength(sqlite.gzipBase64));
    }

    return {
      ...address,
      ...(branch ? { branch } : {}),
      blocked,
      known: rows.map((row) => row.key),
      messages: page(rows, request.known),
      files: files.map((doc) => {
        const metadata = {
          path: doc.path,
          hash: doc.hash,
          ...(doc.executable ? { executable: true } : {}),
        };
        if (doc.hash === hashes.get(doc.path)) return metadata;
        const size = Buffer.byteLength(JSON.stringify(doc));
        if (size > remaining) return metadata;
        remaining -= size;
        return doc;
      }),
      sqlite,
      scheduledTasks,
      pendingRuns,
      activeRunNotice,
      workSnapshotHash: storedPeerWorkHash,
      ...(workSnapshotChanged ? { workSnapshot: localWork } : {}),
      ...(ha ? { ha } : {}),
    };
  });

  const sync = Effect.fn("BotSync.sync")(function* (
    to: EnvironmentId,
    options?: {
      readonly ha?: BotHaSummary;
      readonly mode?: Documents.ReconcileMode;
      readonly onRemoteHa?: (
        remoteHa: BotHaSummary,
        pendingRuns: BotSyncResult["pendingRuns"],
        activeRunNotice: BotSyncResult["activeRunNotice"],
      ) => Effect.Effect<
        {
          readonly isPrimary: boolean;
          readonly mode: Documents.ReconcileMode;
          readonly ha: BotHaSummary | undefined;
        },
        Refused
      >;
    },
  ) {
    const links = yield* PeerLinks.PeerLinks;
    const client = yield* HttpClient.HttpClient;
    if (links.disabled || to === id) return yield* new Refused();
    const peer = yield* links.resolve(to);
    if (peer.link.access !== "full-access") return yield* new Refused();

    const post = Effect.fn("BotSync.post")(
      function* (request: BotSyncRequest) {
        const body = yield* encodeRequest(request);
        if (Buffer.byteLength(body) > budget) return yield* new Refused();
        const response = yield* HttpClient.withScope(client).execute(
          HttpClientRequest.post(`${peer.url}${BOT_SYNC_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${peer.token}` }),
            HttpClientRequest.bodyText(body, "application/json"),
          ),
        );
        if (response.status !== 200) {
          return yield* new Refused({ cause: yield* readPeerErrorCause(response) });
        }
        const result = yield* decodeResponse(yield* response.json);
        if (result.from !== to || result.to !== id) return yield* new Refused();
        const expiresAt = response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER];
        if (expiresAt) {
          const expires = DateTime.make(expiresAt);
          if (Option.isSome(expires)) yield* links.recordExpiry(to, expires.value);
        }
        return result;
      },
      Effect.scoped,
      (effect, request) =>
        effect.pipe(Effect.timeout(request.type === "review" ? "130 seconds" : "20 seconds")),
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(budget)),
    );

    let effectivePrimary = isPrimary;
    let effectiveMode = options?.mode ?? reconcileMode;
    let effectiveHa = options?.ha;
    const rows = yield* readMessages(!effectivePrimary);
    const local = yield* fileOperation(() => Documents.scan(root));
    const localSqliteMeta = yield* fileOperation(() =>
      SqliteSnapshot.snapshotSqlite(root, dir, { includePayload: false }),
    );
    const localTasks = yield* provideReplicaCore(
      ScheduledSync.exportBotScheduledTasks({
        id,
        stateDir: dir,
        isPrimary: effectivePrimary,
        preserveDesiredEnabled: schedulesPaused,
      }),
    );
    const { pendingRuns, activeRunNotice } = yield* provideReplicaCore(
      ScheduledSync.readBotPendingRuns(id),
    );
    const localWork = yield* provideReplicaCore(
      WorkSync.exportLocalBotWorkSnapshot({ id, label: localLabel }),
    ).pipe(Effect.orElseSucceed(() => null));
    const storedPeerWorkHash = yield* provideReplicaCore(WorkSync.getPeerWorkHash(dir, to)).pipe(
      Effect.orElseSucceed(() => null),
    );

    const remote = yield* post({
      type: "compare",
      from: id,
      to,
      known: rows.map((row) => row.key),
      files: local.files.map(({ path: filePath, hash, executable }) => ({
        path: filePath,
        hash,
        ...(executable ? { executable: true } : {}),
      })),
      sqliteHash: localSqliteMeta?.hash ?? null,
      scheduledTasks: localTasks,
      pendingRuns,
      activeRunNotice,
      workSnapshotHash: storedPeerWorkHash,
      ...(effectiveHa ? { ha: effectiveHa } : {}),
    });

    if (remote.workSnapshot !== undefined && remote.workSnapshot !== null) {
      yield* provideReplicaCore(WorkSync.savePeerWorkSnapshot(dir, to, remote.workSnapshot)).pipe(
        Effect.ignoreCause,
      );
    }

    if (remote.ha && options?.onRemoteHa) {
      const updated = yield* options.onRemoteHa(
        remote.ha,
        remote.pendingRuns,
        remote.activeRunNotice,
      );
      effectivePrimary = updated.isPrimary;
      effectiveMode = updated.mode;
      effectiveHa = updated.ha;
    }

    yield* append(to, remote.messages);
    const outgoing = page(rows, remote.known);
    const baseFile = path.join(
      dir,
      `bot-base-${Documents.digest([id, to, root, remote.folderId].join("\0"))}.json`,
    );
    const base = yield* fileOperation(() => Documents.loadBase(baseFile));
    const plan = yield* Effect.try({
      try: () =>
        Documents.reconcile(
          local.files,
          remote.files,
          base,
          new Set([...local.blocked, ...remote.blocked]),
          effectiveMode,
        ),
      catch: refused,
    });

    const baseSqliteHash = base.get(BOT_SQLITE_PATH);
    const localSqliteHash = localSqliteMeta?.hash ?? null;
    const remoteSqlite = remote.sqlite ?? null;
    const remoteSqliteHash = remoteSqlite?.hash ?? null;
    let sqliteAction: "none" | "push" | "pull" = "none";
    let sqliteDiverged = false;
    if (localSqliteHash === remoteSqliteHash) {
      if (localSqliteHash !== null) plan.next.set(BOT_SQLITE_PATH, localSqliteHash);
    } else if (effectiveMode === "prefer-local") {
      if (localSqliteHash !== null) {
        sqliteAction = "push";
        plan.next.set(BOT_SQLITE_PATH, localSqliteHash);
      }
    } else if (effectiveMode === "prefer-remote") {
      if (remoteSqlite !== null && remoteSqlite.gzipBase64 !== undefined) {
        sqliteAction = "pull";
        plan.next.set(BOT_SQLITE_PATH, remoteSqlite.hash);
      }
    } else if (
      localSqliteHash !== null &&
      (remoteSqliteHash === (baseSqliteHash ?? null) ||
        remoteSqliteHash === null ||
        (effectivePrimary && localSqliteHash !== (baseSqliteHash ?? null)))
    ) {
      sqliteAction = "push";
      plan.next.set(BOT_SQLITE_PATH, localSqliteHash);
    } else if (remoteSqlite !== null && remoteSqlite.gzipBase64 !== undefined) {
      sqliteAction = "pull";
      sqliteDiverged =
        localSqliteHash !== null &&
        localSqliteHash !== (baseSqliteHash ?? null) &&
        remoteSqliteHash !== (baseSqliteHash ?? null);
      plan.next.set(BOT_SQLITE_PATH, remoteSqlite.hash);
    } else if (baseSqliteHash !== undefined) {
      plan.next.set(BOT_SQLITE_PATH, baseSqliteHash);
    }

    const taskPlan = ScheduledSync.reconcileBotScheduledTasks(
      localTasks,
      remote.scheduledTasks ?? [],
      effectiveMode,
    );

    if (outgoing.length) {
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: outgoing,
        changes: [],
        ...(effectiveHa ? { ha: effectiveHa } : {}),
      });
    }
    for (const change of plan.push) {
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: [],
        changes: [change],
        ...(effectiveHa ? { ha: effectiveHa } : {}),
      });
    }
    if (sqliteAction === "push") {
      const fullSnapshot = yield* fileOperation(() =>
        SqliteSnapshot.snapshotSqlite(root, dir, { includePayload: true }),
      );
      if (fullSnapshot !== null) {
        yield* post({
          type: "apply",
          from: id,
          to,
          folderId: remote.folderId,
          messages: [],
          changes: [],
          sqlite: fullSnapshot,
          sqliteExpectedHash: remoteSqliteHash,
          ...(effectiveHa ? { ha: effectiveHa } : {}),
        });
      }
    }
    if (taskPlan.push.length > 0) {
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: [],
        changes: [],
        scheduledTasks: taskPlan.push,
        ...(effectiveHa ? { ha: effectiveHa } : {}),
      });
    }
    if (localWork !== null && localWork.contentHash !== (remote.workSnapshotHash ?? null)) {
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: [],
        changes: [],
        workSnapshot: localWork,
        ...(effectiveHa ? { ha: effectiveHa } : {}),
      });
    }

    if (
      plan.pull.length > 0 ||
      sqliteAction === "pull" ||
      plan.next.size !== base.size ||
      [...plan.next].some(([name, hash]) => base.get(name) !== hash)
    ) {
      const needsWrite = plan.pull.length > 0 || sqliteAction === "pull";
      yield* commands.withLock(
        threadId,
        (needsWrite ? idle() : checkFolder()).pipe(
          Effect.andThen(
            fileOperation(async () => {
              if (plan.pull.length > 0) {
                await Documents.apply(root, dir, plan.pull);
              }
              if (sqliteAction === "pull" && remoteSqlite !== null) {
                await SqliteSnapshot.restoreSqliteSnapshot(root, dir, remoteSqlite, {
                  expectedHash: localSqliteHash,
                  ...(sqliteDiverged ? { backupPrefix: "diverged" } : {}),
                });
              }
              if (
                plan.next.size !== base.size ||
                [...plan.next].some(([name, hash]) => base.get(name) !== hash)
              ) {
                await Documents.saveBase(baseFile, plan.next);
              }
            }),
          ),
        ),
      );
    }

    if (taskPlan.pull.length > 0) {
      yield* provideReplicaCore(
        ScheduledSync.applyBotScheduledTasks({
          id,
          stateDir: dir,
          entries: taskPlan.pull,
          activateEnabled: effectivePrimary,
          ensureThread: input.ensureThread,
        }),
      );
    }

    const branch = remote.branch;
    if (!branch) return;
    const combined = [...rows, ...remote.messages];
    const shared = new Set([...remote.known, ...outgoing.map((row) => row.key)]);
    const present = new Set(combined.map((row) => row.key));
    if (![...branch.source, ...branch.target].every((key) => present.has(key) && shared.has(key))) {
      return;
    }
    let previous: BotProposal | undefined;
    for (const round of [1, 2, 3] as const) {
      yield* idle();
      const proposal = yield* negotiation.decide({
        source: id,
        target: to,
        branch,
        rows: combined,
        round,
        previous,
      });
      const response = yield* post({
        type: "review",
        from: id,
        to,
        folderId: remote.folderId,
        key: branch.key,
        round,
        proposal,
      });
      if (!response.counter) {
        const result = response.messages[0];
        if (!result?.handoff || result.key !== branch.key || result.role !== "assistant") {
          return yield* new Refused();
        }
        yield* append(to, [result]);
        return;
      }
      if (!Negotiation.safeProposal(response.counter)) return yield* new Refused();
      previous = response.counter;
    }
    return yield* new Refused();
  });

  return { receive, sync, isBusy, readMessages, append, folderId };
});

export const make = Effect.fn("BotSync.make")(function* (input: {
  stateDir: string;
  botFolder: Effect.Effect<Option.Option<string>>;
  ensureThread?: Effect.Effect<void, Refused>;
  negotiate: Negotiation.Negotiate;
  autoStartMonitor?: boolean;
}) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const descriptor = yield* environment.getDescriptor;
  const id = descriptor.environmentId;
  const localLabel = descriptor.label;

  const lock = yield* Semaphore.make(1);
  const reviewing = yield* Semaphore.make(1);
  const policyFile = path.join(input.stateDir, "bot-sync.jsonc");

  // Runtime monitor state (not persisted; reinitialized cleanly on boot).
  const startedAtMs = yield* Clock.currentTimeMillis;
  const lastMonitorTickMs = yield* Ref.make(0);
  const silenceFloorMs = yield* Ref.make(startedAtMs);
  const consecutiveProbeFailures = yield* Ref.make(0);
  const lastFullSyncAttemptMs = yield* Ref.make(0);
  const lastGitPushAtMs = yield* Ref.make(0);
  const cleanSyncStreak = yield* Ref.make(0);
  const localBotIdleSinceMs = yield* Ref.make(startedAtMs);
  const startupFenceDone = yield* Ref.make(false);
  const fencingRef = yield* Ref.make(false);
  const pendingPairHandshake = yield* Ref.make<{
    readonly peerId: EnvironmentId;
    readonly nonce: string;
    readonly expiresAtMs: number;
    inboundSessionId: string | null;
  } | null>(null);

  const services = yield* Effect.context<
    | ProjectionStore.ProjectionStoreV2
    | EventSink.EventSinkV2
    | ThreadCommandExecutor.ThreadCommandExecutor
    | FileSystem.FileSystem
    | Path.Path
  >();
  const optionalScheduled = yield* Effect.serviceOption(ScheduledTaskService.ScheduledTaskService);
  const optionalFolders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const optionalRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const optionalThreads = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const optionalSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const optionalUsage = yield* Effect.serviceOption(UsageService.UsageService);
  const ensureThread =
    input.ensureThread ??
    (Option.isSome(optionalFolders) && Option.isSome(optionalThreads)
      ? ensureBotThread({
          id,
          botFolder: input.botFolder,
          store: Context.get(services, ProjectionStore.ProjectionStoreV2),
          folders: optionalFolders.value,
          threads: optionalThreads.value,
          settings,
        })
      : Effect.fail(new Refused({ cause: "bot thread creation unavailable" })));

  const provideServices = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | ProjectionStore.ProjectionStoreV2
      | EventSink.EventSinkV2
      | ThreadCommandExecutor.ThreadCommandExecutor
      | FileSystem.FileSystem
      | Path.Path
    >,
  ): Effect.Effect<A, E> => {
    let out: Effect.Effect<A, E> = effect.pipe(Effect.provide(services));
    if (Option.isSome(optionalScheduled)) {
      out = out.pipe(
        Effect.provideService(ScheduledTaskService.ScheduledTaskService, optionalScheduled.value),
      );
    }
    if (Option.isSome(optionalFolders)) {
      out = out.pipe(
        Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, optionalFolders.value),
      );
    }
    if (Option.isSome(optionalRunner)) {
      out = out.pipe(Effect.provideService(ProcessRunner.ProcessRunner, optionalRunner.value));
    }
    if (Option.isSome(optionalThreads)) {
      out = out.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, optionalThreads.value),
      );
    }
    if (Option.isSome(optionalSql)) {
      out = out.pipe(Effect.provideService(SqlClient.SqlClient, optionalSql.value));
    }
    if (Option.isSome(optionalUsage)) {
      out = out.pipe(Effect.provideService(UsageService.UsageService, optionalUsage.value));
    }
    return out;
  };

  const policyAllowedByManagedLimits = () => {
    const limits = settings.managedPolicy?.limits;
    return !(
      limits?.linkedEnvironments === false ||
      (limits?.maxRuntimeMode && limits.maxRuntimeMode !== "full-access")
    );
  };

  const readPolicy = Effect.gen(function* () {
    if (!policyAllowedByManagedLimits() || !(yield* fs.exists(policyFile))) {
      return null;
    }
    const errors: ParseError[] = [];
    const parsed: unknown = parse(yield* fs.readFileString(policyFile), errors);
    if (errors.length) return yield* new Refused({ cause: "invalid policy jsonc" });
    const approved = yield* decodePolicy(parsed);
    const distinctPeers = new Set([
      ...approved.outbound,
      ...approved.inbound.map((entry) => entry.environmentId),
    ]);
    if (approved.outbound.length > 1 || approved.inbound.length > 1 || distinctPeers.size > 1) {
      return yield* new Refused({ cause: "policy allows at most one peer" });
    }
    return approved;
  });

  const writePolicy = Effect.fn("BotSync.writePolicy")(function* (next: Policy) {
    const raw = yield* encodePolicy(next);
    yield* writeFileStringAtomically({
      filePath: policyFile,
      contents: formatJsonPretty(raw),
    }).pipe(Effect.provide(services));
  });

  const resolveBotRoot = Effect.fn("BotSync.resolveBotRoot")(function* (expectedFolder?: string) {
    const root = yield* input.botFolder;
    if (Option.isNone(root)) return yield* new Refused({ cause: "bot folder unavailable" });
    const folder = expectedFolder ?? root.value;
    if (
      root.value !== folder ||
      path.dirname(folder) === folder ||
      folder === input.stateDir ||
      folder.startsWith(input.stateDir + path.sep) ||
      input.stateDir.startsWith(folder + path.sep)
    ) {
      return yield* new Refused({ cause: "invalid bot folder" });
    }
    if (!(yield* fs.exists(folder))) return yield* new Refused({ cause: "bot folder missing" });
    if ((yield* fs.realPath(folder)) !== folder) {
      return yield* new Refused({ cause: "bot folder must be physical path" });
    }
    return folder;
  });

  const loadOrInitHaState = Effect.fn("BotSync.loadOrInitHaState")(function* (
    approved: Policy,
  ): Effect.fn.Return<Failover.BotHaState | null, Refused> {
    const peerId = peerOfPolicy(approved);
    if (peerId === null) return null;
    const preferredPrimaryId = explicitPreferredPrimary(id, peerId, approved);
    const existing = yield* Failover.loadHaState(input.stateDir).pipe(
      Effect.provide(services),
      Effect.mapError(refused),
    );
    if (existing !== null && existing.peerEnvironmentId === peerId) {
      if (existing.preferredPrimaryId !== preferredPrimaryId) {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const updated: Failover.BotHaState =
          preferredPrimaryId === null
            ? {
                ...existing,
                preferredPrimaryId: null,
                role: null,
                primaryEnvironmentId: null,
                epoch: 0,
              }
            : existing.role === null
              ? {
                  ...Failover.initialHaState({ localId: id, peerId, preferredPrimaryId, nowIso }),
                  lastPeerContactAt: existing.lastPeerContactAt,
                  lastSyncAt: existing.lastSyncAt,
                  lastSyncError: existing.lastSyncError,
                }
              : { ...existing, preferredPrimaryId };
        yield* Failover.saveHaState(input.stateDir, updated).pipe(
          Effect.provide(services),
          Effect.mapError(refused),
        );
        return updated;
      }
      return existing;
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const created = Failover.initialHaState({
      localId: id,
      peerId,
      preferredPrimaryId,
      nowIso,
    });
    yield* Failover.saveHaState(input.stateDir, created).pipe(
      Effect.provide(services),
      Effect.mapError(refused),
    );
    return created;
  });

  const saveState = (next: Failover.BotHaState) =>
    Failover.saveHaState(input.stateDir, next).pipe(
      Effect.provide(services),
      Effect.mapError(refused),
    );

  const openReplica = Effect.fn("BotSync.openReplica")(function* (
    folder: string,
    isPrimary: boolean,
    reconcileMode: Documents.ReconcileMode,
    schedulesPaused = false,
  ) {
    const validFolder = yield* resolveBotRoot(folder);
    return yield* provideServices(
      makeReplica({
        id,
        root: validFolder,
        dir: input.stateDir,
        label: localLabel,
        ensureThread,
        negotiate: input.negotiate,
        isPrimary,
        reconcileMode,
        schedulesPaused,
      }),
    );
  });

  const postToPeer = Effect.fn("BotSync.postToPeer")(
    function* (to: EnvironmentId, request: BotSyncRequest, _timeoutSeconds = 10) {
      if (links.disabled || to === id) return yield* new Refused({ cause: "peer links disabled" });
      const peer = yield* links.resolve(to).pipe(Effect.mapError(refused));
      if (peer.link.access !== "full-access") {
        return yield* new Refused({ cause: "peer link requires full-access" });
      }
      const body = yield* encodeRequest(request).pipe(Effect.mapError(refused));
      if (Buffer.byteLength(body) > budget)
        return yield* new Refused({ cause: "payload too large" });
      const response = yield* HttpClient.withScope(httpClient)
        .execute(
          HttpClientRequest.post(`${peer.url}${BOT_SYNC_ROUTE}`).pipe(
            HttpClientRequest.setHeaders({ authorization: `Bearer ${peer.token}` }),
            HttpClientRequest.bodyText(body, "application/json"),
          ),
        )
        .pipe(Effect.mapError(refused));
      if (response.status !== 200) {
        return yield* new Refused({ cause: yield* readPeerErrorCause(response) });
      }
      const result = yield* response.json.pipe(
        Effect.flatMap(decodeResponse),
        Effect.mapError(refused),
      );
      if (result.from !== to || result.to !== id) {
        return yield* new Refused({ cause: "peer identity mismatch" });
      }
      const expiresAt = response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER];
      if (expiresAt) {
        const expires = DateTime.make(expiresAt);
        if (Option.isSome(expires)) yield* links.recordExpiry(to, expires.value);
      }
      return result;
    },
    Effect.scoped,
    (effect, _to, _req, timeoutSeconds = 10) =>
      effect.pipe(
        Effect.timeout(`${timeoutSeconds} seconds`),
        Effect.mapError(refused),
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(budget)),
      ),
  );

  const pauseLocalBotSchedules = (paused: boolean) =>
    provideServices(
      ScheduledSync.setBotScheduledTasksPaused({
        id,
        stateDir: input.stateDir,
        paused,
      }),
    ).pipe(Effect.ignoreCause);

  const promoteLocally = Effect.fn("BotSync.promoteLocally")(function* (
    approved: Policy,
    current: Failover.BotHaState,
    nextEpoch: number,
    automatic: boolean,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const replica = yield* openReplica(approved.folder, true, "prefer-local");
    const completedMessages = yield* replica
      .readMessages(false)
      .pipe(Effect.orElseSucceed(() => [] as BotMessage[]));
    const completedTexts = new Set(completedMessages.map((row) => row.text));
    const alreadyDispatched = new Set(current.dispatchedFailoverRunKeys);

    let nextState: Failover.BotHaState = {
      ...current,
      role: "primary",
      primaryEnvironmentId: id,
      epoch: nextEpoch,
      takeoverAt: automatic ? nowIso : current.takeoverAt,
    };
    yield* saveState(nextState);
    yield* Ref.set(fencingRef, false);
    yield* pauseLocalBotSchedules(false);

    // Re-queue unstarted pending runs mirrored from the failed primary.
    if (current.pendingRuns.length > 0) {
      const newlyDispatched = yield* provideServices(
        ScheduledSync.dispatchFailoverPendingRuns({
          id,
          pendingRuns: current.pendingRuns,
          alreadyDispatchedKeys: alreadyDispatched,
          completedMessageTexts: completedTexts,
          ensureThread,
        }),
      ).pipe(Effect.orElseSucceed(() => [] as string[]));
      const dispatchedSet = new Set([...alreadyDispatched, ...newlyDispatched]);
      nextState = {
        ...nextState,
        pendingRuns: current.pendingRuns.filter((run) => !dispatchedSet.has(run.key)),
        dispatchedFailoverRunKeys: [...dispatchedSet],
      };
    }

    // Surface an interrupted mid-flight turn as a non-executing handoff note instead of blindly re-running it.
    if (
      automatic &&
      current.activeRunNotice !== null &&
      !alreadyDispatched.has(current.activeRunNotice.key)
    ) {
      const notice = current.activeRunNotice;
      yield* replica
        .append(current.peerEnvironmentId, [
          {
            key: notice.key,
            handoff: true,
            role: "assistant",
            createdAt: nowIso,
            text: `Failover takeover: the previous primary stopped while running a turn ("${notice.text}"). Verify whether that work finished before repeating it.`,
          },
        ])
        .pipe(Effect.ignore);
      nextState = {
        ...nextState,
        activeRunNotice: null,
        dispatchedFailoverRunKeys: [...nextState.dispatchedFailoverRunKeys, notice.key],
      };
    }

    yield* saveState(nextState);
    yield* Effect.logInfo("Bot promoted to primary", {
      epoch: nextEpoch,
      automatic,
      peer: current.peerEnvironmentId,
    });
    return nextState;
  });

  const stepDownLocally = Effect.fn("BotSync.stepDownLocally")(function* (
    current: Failover.BotHaState,
    nextEpoch: number,
    primaryEnvironmentId: EnvironmentId,
    diverged: boolean,
  ) {
    // Pause scheduled tasks BEFORE persisting standby so no overlapping run can fire.
    yield* pauseLocalBotSchedules(true);
    const nextState: Failover.BotHaState = {
      ...current,
      role: "standby",
      primaryEnvironmentId,
      epoch: nextEpoch,
      diverged: current.diverged || diverged,
    };
    yield* saveState(nextState);
    yield* Ref.set(fencingRef, false);
    yield* Effect.logInfo("Bot stepped down to standby", {
      epoch: nextEpoch,
      primaryEnvironmentId,
      diverged: nextState.diverged,
    });
    return nextState;
  });

  const reconcileHaWithPeer = Effect.fn("BotSync.reconcileHaWithPeer")(function* (
    current: Failover.BotHaState,
    remoteHa: BotHaSummary,
    nowIso: string,
    remotePendingRuns?: ReadonlyArray<Failover.BotHaState["pendingRuns"][number]>,
    remoteActiveNotice?: Failover.BotHaState["activeRunNotice"],
  ) {
    if (current.role === null || current.preferredPrimaryId === null) {
      const updated: Failover.BotHaState = { ...current, lastPeerContactAt: nowIso };
      yield* saveState(updated);
      return updated;
    }
    const decision = Failover.decideLeadership(
      {
        id,
        epoch: current.epoch,
        role: current.role,
        preferredPrimaryId: current.preferredPrimaryId,
      },
      {
        id: current.peerEnvironmentId,
        epoch: remoteHa.epoch,
        role: remoteHa.role,
        preferredPrimaryId: remoteHa.preferredPrimaryId,
      },
    );

    let updated: Failover.BotHaState = {
      ...current,
      lastPeerContactAt: nowIso,
      diverged: current.diverged || decision.diverged,
    };

    if (decision.winner === "remote") {
      if (
        current.role === "primary" ||
        current.epoch !== decision.epoch ||
        current.primaryEnvironmentId !== decision.primaryEnvironmentId
      ) {
        updated = yield* stepDownLocally(
          updated,
          decision.epoch,
          decision.primaryEnvironmentId,
          decision.diverged,
        );
      } else {
        yield* pauseLocalBotSchedules(true);
        yield* saveState(updated);
      }
      if (remotePendingRuns !== undefined || remoteActiveNotice !== undefined) {
        updated = {
          ...updated,
          ...(remotePendingRuns !== undefined ? { pendingRuns: [...remotePendingRuns] } : {}),
          ...(remoteActiveNotice !== undefined ? { activeRunNotice: remoteActiveNotice } : {}),
        };
        yield* saveState(updated);
      }
      return updated;
    }

    // Local wins leadership.
    if (
      updated.epoch !== decision.epoch ||
      updated.primaryEnvironmentId !== id ||
      updated.role !== "primary"
    ) {
      updated = {
        ...updated,
        role: "primary",
        primaryEnvironmentId: id,
        epoch: decision.epoch,
      };
      yield* saveState(updated);
      yield* pauseLocalBotSchedules(false);
    } else {
      yield* saveState(updated);
    }
    return updated;
  });

  const performFullSync = Effect.fn("BotSync.performFullSync")(function* (
    approved: Policy,
    peer: EnvironmentId,
    state: Failover.BotHaState,
    schedulesPaused = false,
  ) {
    const mode = Failover.reconcileModeForHa(state.role, state.diverged);
    const replica = yield* openReplica(
      approved.folder,
      state.role === "primary",
      mode,
      schedulesPaused,
    );
    const botBusy = yield* replica.isBusy();
    const localHa = Failover.toHaSummary(state, botBusy);
    let latestState = state;

    const syncOutcome = yield* replica
      .sync(peer, {
        ...(localHa === undefined ? {} : { ha: localHa }),
        mode,
        onRemoteHa: Effect.fn("BotSync.onRemoteHa")(
          function* (remoteHa, remotePendingRuns, remoteActiveNotice) {
            const nowIso = DateTime.formatIso(yield* DateTime.now);
            latestState = yield* reconcileHaWithPeer(
              latestState,
              remoteHa,
              nowIso,
              remotePendingRuns,
              remoteActiveNotice,
            );
            return {
              isPrimary: latestState.role === "primary",
              mode: Failover.reconcileModeForHa(latestState.role, latestState.diverged),
              ha: Failover.toHaSummary(latestState, botBusy),
            };
          },
        ),
      })
      .pipe(
        Effect.provideService(PeerLinks.PeerLinks, links),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.result,
      );

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    if (syncOutcome._tag === "Success") {
      latestState = {
        ...latestState,
        lastPeerContactAt: nowIso,
        lastSyncAt: nowIso,
        lastSyncError: null,
        diverged: false,
      };
      yield* saveState(latestState);
      yield* Ref.set(consecutiveProbeFailures, 0);
      yield* Ref.update(cleanSyncStreak, (n) => n + 1);
      return latestState;
    }

    const reason = failureKind(syncOutcome.failure);
    latestState = {
      ...latestState,
      lastSyncError: reason === "HTTP 409" ? null : reason,
    };
    yield* saveState(latestState);
    if (reason === "unreachable" || reason === "HTTP 409") {
      yield* Effect.logDebug("Bot sync deferred", { peer, reason });
    } else {
      yield* Effect.logWarning("Bot sync failed", { peer, reason });
    }
    return latestState;
  });

  const executeHandoverToPeer = Effect.fn("BotSync.executeHandoverToPeer")(function* (
    approved: Policy,
    current: Failover.BotHaState,
  ) {
    const peer = current.peerEnvironmentId;
    if (!approved.outbound.includes(peer)) {
      return yield* new Refused({ cause: "outbound peer link required for handover" });
    }
    const replica = yield* openReplica(approved.folder, true, "prefer-local");
    if (yield* replica.isBusy()) {
      return yield* new Refused({ cause: 409 });
    }

    // 1. Pause local bot scheduled tasks BEFORE flushing and stepping down.
    yield* pauseLocalBotSchedules(true);

    // 2. Flush latest state to peer before transferring primary role (preserve desired schedule flags).
    const flushed = yield* performFullSync(approved, peer, current, true);
    if (flushed.lastSyncError !== null) {
      yield* pauseLocalBotSchedules(false);
      return yield* new Refused({ cause: flushed.lastSyncError });
    }

    // 3. Step down locally at nextEpoch, then ask peer to activate primary.
    const nextEpoch = flushed.epoch + 1;
    const steppedDown = yield* stepDownLocally(flushed, nextEpoch, peer, false);
    const ack = yield* postToPeer(
      peer,
      {
        type: "handover",
        from: id,
        to: peer,
        folderId: replica.folderId,
        nextEpoch,
        nextPrimaryEnvironmentId: peer,
      },
      15,
    ).pipe(Effect.result);

    if (ack._tag === "Failure" || ack.success.ha?.accepted !== true) {
      // Roll back to primary so the pair is never left with zero primaries.
      yield* promoteLocally(approved, steppedDown, nextEpoch + 1, false);
      return yield* new Refused({
        cause: ack._tag === "Failure" ? failureKind(ack.failure) : "peer declined handover",
      });
    }
    yield* Ref.set(cleanSyncStreak, 0);
    return steppedDown;
  });

  const accept = Effect.fn("BotSync.accept")(
    function* (caller: EnvironmentAuth.McpClientSession, request: BotSyncRequest) {
      if (request.to !== id || request.from === id) {
        return yield* new Refused({ status: 403, cause: "peer identity mismatch" });
      }

      // One-click pairing handshake over an authenticated full-access peer link.
      if (request.type === "pair-back") {
        const pending = yield* Ref.get(pendingPairHandshake);
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          pending === null ||
          pending.peerId !== request.from ||
          pending.nonce !== request.pairNonce ||
          nowMs > pending.expiresAtMs
        ) {
          return yield* new Refused({ status: 403, cause: "invalid pairing handshake" });
        }
        pending.inboundSessionId = caller.sessionId;
        const folder = yield* resolveBotRoot();
        return {
          from: id,
          to: request.from,
          folderId: Documents.digest(folder),
          blocked: [],
          known: [],
          messages: [],
          files: [],
        } satisfies BotSyncResult;
      }

      if (request.type === "pair-setup") {
        if (!policyAllowedByManagedLimits()) {
          return yield* new Refused({ status: 403, cause: "managed policy disables bot sync" });
        }
        const existingPolicy = yield* readPolicy.pipe(Effect.orElseSucceed(() => null));
        const existingPeer = existingPolicy ? peerOfPolicy(existingPolicy) : null;
        if (existingPeer !== null && existingPeer !== request.from) {
          return yield* new Refused({ cause: 409 });
        }
        const folder = yield* resolveBotRoot();
        // Check if this host also has a full-access link back to request.from for bidirectional HA.
        let bidirectional = false;
        const backLink = yield* links.resolve(request.from).pipe(Effect.option);
        if (Option.isSome(backLink) && backLink.value.link.access === "full-access") {
          const backAck = yield* postToPeer(
            request.from,
            {
              type: "pair-back",
              from: id,
              to: request.from,
              pairNonce: request.pairNonce,
            },
            10,
          ).pipe(Effect.result);
          bidirectional = backAck._tag === "Success";
        }
        const nextPolicy: Policy = {
          folder,
          outbound: bidirectional ? [request.from] : [],
          inbound: [{ environmentId: request.from, sessionId: caller.sessionId }],
          preferredPrimary: request.preferredPrimaryId,
          autoFailover: request.autoFailover,
          autoFailback: request.autoFailback,
          failoverTimeoutSeconds: request.failoverTimeoutSeconds,
          heartbeatIntervalSeconds: request.heartbeatIntervalSeconds,
          gitAutoPush: request.gitAutoPush,
          gitPushIntervalSeconds: request.gitPushIntervalSeconds,
        };
        yield* writePolicy(nextPolicy);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const nextState = Failover.initialHaState({
          localId: id,
          peerId: request.from,
          preferredPrimaryId: request.preferredPrimaryId,
          nowIso,
        });
        yield* saveState(nextState);
        yield* pauseLocalBotSchedules(nextState.role !== "primary");
        yield* Ref.set(startupFenceDone, true);
        yield* Ref.set(fencingRef, false);
        yield* Ref.set(silenceFloorMs, yield* Clock.currentTimeMillis);
        yield* Ref.set(consecutiveProbeFailures, 0);

        const pairHa = Failover.toHaSummary(nextState, false, true);
        return {
          from: id,
          to: request.from,
          folderId: Documents.digest(folder),
          blocked: [],
          known: [],
          messages: [],
          files: [],
          ...(pairHa === undefined ? {} : { ha: pairHa }),
          bidirectional,
        } satisfies BotSyncResult;
      }

      const approved = yield* readPolicy;
      if (
        !approved?.inbound.some(
          (entry) => entry.environmentId === request.from && entry.sessionId === caller.sessionId,
        )
      ) {
        return yield* new Refused({ status: 403, cause: "peer session not approved" });
      }

      if (request.type === "pair-remove") {
        if (yield* fs.exists(policyFile)) {
          yield* fs.remove(policyFile).pipe(Effect.ignore);
        }
        yield* Failover.removeHaState(input.stateDir).pipe(Effect.provide(services));
        yield* WorkSync.removePeerWorkSnapshots(input.stateDir).pipe(Effect.provide(services));
        return {
          from: id,
          to: request.from,
          folderId: Documents.digest(approved.folder),
          blocked: [],
          known: [],
          messages: [],
          files: [],
        } satisfies BotSyncResult;
      }

      const haState = yield* loadOrInitHaState(approved);
      if (haState === null) {
        return yield* new Refused({ status: 403, cause: "bot sync has no paired peer" });
      }

      if (request.type === "heartbeat") {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const updated = yield* reconcileHaWithPeer(
          haState,
          request.ha,
          nowIso,
          request.pendingRuns,
          request.activeRunNotice,
        );
        yield* Ref.set(consecutiveProbeFailures, 0);
        const replica = yield* openReplica(
          approved.folder,
          updated.role === "primary",
          Failover.reconcileModeForHa(updated.role, updated.diverged),
        );
        const botBusy = yield* replica.isBusy();
        const { pendingRuns, activeRunNotice } =
          updated.role === "primary"
            ? yield* provideServices(ScheduledSync.readBotPendingRuns(id))
            : { pendingRuns: undefined, activeRunNotice: undefined };
        const hbHa = Failover.toHaSummary(updated, botBusy, true);
        return {
          from: id,
          to: request.from,
          folderId: replica.folderId,
          blocked: [],
          known: [],
          messages: [],
          files: [],
          ...(hbHa === undefined ? {} : { ha: hbHa }),
          ...(pendingRuns !== undefined ? { pendingRuns } : {}),
          ...(activeRunNotice !== undefined ? { activeRunNotice } : {}),
        } satisfies BotSyncResult;
      }

      if (request.type === "handover") {
        if (haState.role === null) {
          return yield* new Refused({
            status: 403,
            cause: "failover is not enabled on this policy",
          });
        }
        if (request.nextEpoch <= haState.epoch) {
          const declinedHa = Failover.toHaSummary(haState, false, false);
          return {
            from: id,
            to: request.from,
            folderId: Documents.digest(approved.folder),
            blocked: [],
            known: [],
            messages: [],
            files: [],
            ...(declinedHa === undefined ? {} : { ha: declinedHa }),
          } satisfies BotSyncResult;
        }
        const nextState =
          request.nextPrimaryEnvironmentId === id
            ? yield* promoteLocally(approved, haState, request.nextEpoch, false)
            : yield* stepDownLocally(
                haState,
                request.nextEpoch,
                request.nextPrimaryEnvironmentId,
                false,
              );
        const acceptedHa = Failover.toHaSummary(nextState, false, true);
        return {
          from: id,
          to: request.from,
          folderId: Documents.digest(approved.folder),
          blocked: [],
          known: [],
          messages: [],
          files: [],
          ...(acceptedHa === undefined ? {} : { ha: acceptedHa }),
        } satisfies BotSyncResult;
      }

      // compare / apply / review
      let activeState = haState;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      if ("ha" in request && request.ha !== undefined) {
        activeState = yield* reconcileHaWithPeer(
          activeState,
          request.ha,
          nowIso,
          "pendingRuns" in request ? request.pendingRuns : undefined,
          "activeRunNotice" in request ? request.activeRunNotice : undefined,
        );
      } else {
        activeState = { ...activeState, lastPeerContactAt: nowIso };
        yield* saveState(activeState);
      }

      const replica = yield* openReplica(
        approved.folder,
        activeState.role === "primary",
        Failover.reconcileModeForHa(activeState.role, activeState.diverged),
        yield* Ref.get(fencingRef),
      );
      const botBusy = yield* replica.isBusy();
      const result = yield* provideServices(
        replica.receive(request, Failover.toHaSummary(activeState, botBusy)),
      ).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Bot sync could not process peer changes", {
            reason: failureKind(error),
          }),
        ),
      );

      if (request.type === "apply") {
        yield* saveState({
          ...activeState,
          lastPeerContactAt: nowIso,
          lastSyncAt: nowIso,
          lastSyncError: null,
        });
      }
      return result;
    },
    (effect, _caller, request) =>
      request.type === "review"
        ? effect.pipe(
            reviewing.withPermitsIfAvailable(1),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(new Refused({ cause: 409 })),
                onSome: Effect.succeed,
              }),
            ),
          )
        : request.type === "heartbeat" || request.type === "pair-back"
          ? effect
          : lock.withPermit(effect),
    Effect.mapError(refused),
  );

  const runStartupOrWakeFence = Effect.fn("BotSync.fence")(function* (
    approved: Policy,
    current: Failover.BotHaState,
  ) {
    if (approved.autoFailover === false || current.role !== "primary") {
      yield* Ref.set(startupFenceDone, true);
      yield* Ref.set(fencingRef, false);
      if (current.role === "standby") {
        yield* pauseLocalBotSchedules(true);
      }
      return current;
    }

    yield* Ref.set(fencingRef, true);
    yield* pauseLocalBotSchedules(true);
    const peer = current.peerEnvironmentId;
    let resolved = current;

    if (approved.outbound.includes(peer)) {
      const fenceHa = Failover.toHaSummary(current, false);
      if (fenceHa !== undefined) {
        const folderId = Documents.digest(approved.folder);
        const hb = yield* postToPeer(
          peer,
          {
            type: "heartbeat",
            from: id,
            to: peer,
            folderId,
            ha: fenceHa,
            sentAt: DateTime.formatIso(yield* DateTime.now),
          },
          8,
        ).pipe(Effect.result);

        if (hb._tag === "Success" && hb.success.ha) {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          resolved = yield* reconcileHaWithPeer(
            current,
            hb.success.ha,
            nowIso,
            hb.success.pendingRuns,
            hb.success.activeRunNotice,
          );
        }
      }
    }

    yield* Ref.set(startupFenceDone, true);
    yield* Ref.set(fencingRef, false);
    if (resolved.role === "primary") {
      yield* pauseLocalBotSchedules(false);
    }
    return resolved;
  });

  const runMonitorTick = Effect.fn("BotSync.monitorTick")(
    function* () {
      const approved = yield* readPolicy;
      if (!approved) return;
      const peer = peerOfPolicy(approved);
      if (!peer) return;

      const nowMs = yield* Clock.currentTimeMillis;
      const heartbeatIntervalMs =
        (approved.heartbeatIntervalSeconds ?? Failover.DEFAULT_HEARTBEAT_INTERVAL_SECONDS) * 1_000;
      const failoverTimeoutMs =
        (approved.failoverTimeoutSeconds ?? Failover.DEFAULT_FAILOVER_TIMEOUT_SECONDS) * 1_000;
      const prevTickMs = yield* Ref.get(lastMonitorTickMs);
      const wakeJump = Failover.detectWakeJump(prevTickMs, nowMs, heartbeatIntervalMs);
      yield* Ref.set(lastMonitorTickMs, nowMs);

      let state = yield* loadOrInitHaState(approved);
      if (!state) return;

      // 1. Startup or wake-from-sleep fencing before allowing primary scheduled work or standby promotion.
      const fencedOnce = yield* Ref.get(startupFenceDone);
      if (!fencedOnce || wakeJump) {
        if (state.role === null) {
          yield* Ref.set(startupFenceDone, true);
        } else if (state.role === "standby") {
          yield* Ref.set(silenceFloorMs, nowMs);
          yield* Ref.set(consecutiveProbeFailures, 0);
          yield* pauseLocalBotSchedules(true);
          yield* Ref.set(startupFenceDone, true);
        } else {
          state = yield* runStartupOrWakeFence(approved, state);
        }
      }

      // Track local bot idle duration (for safe optional auto-failback).
      const replicaCheck = yield* openReplica(
        approved.folder,
        state.role === "primary",
        Failover.reconcileModeForHa(state.role, state.diverged),
      ).pipe(Effect.option);
      const localBusy = Option.isSome(replicaCheck) ? yield* replicaCheck.value.isBusy() : false;
      if (localBusy) {
        yield* Ref.set(localBotIdleSinceMs, nowMs);
      }

      // 2. Lightweight heartbeat (when HA failover is configured; works even while bot runs a turn).
      const hasOutbound = approved.outbound.includes(peer);
      let peerReachableNow = false;
      const localHa = Failover.toHaSummary(state, localBusy);
      if (hasOutbound && localHa !== undefined) {
        const { pendingRuns, activeRunNotice } =
          state.role === "primary"
            ? yield* provideServices(ScheduledSync.readBotPendingRuns(id))
            : { pendingRuns: undefined, activeRunNotice: undefined };
        const hb = yield* postToPeer(
          peer,
          {
            type: "heartbeat",
            from: id,
            to: peer,
            folderId: Documents.digest(approved.folder),
            ha: localHa,
            sentAt: DateTime.formatIso(yield* DateTime.now),
            ...(pendingRuns !== undefined ? { pendingRuns } : {}),
            ...(activeRunNotice !== undefined ? { activeRunNotice } : {}),
          },
          10,
        ).pipe(Effect.result);

        if (hb._tag === "Success") {
          peerReachableNow = true;
          yield* Ref.set(consecutiveProbeFailures, 0);
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          if (hb.success.ha) {
            state = yield* reconcileHaWithPeer(
              state,
              hb.success.ha,
              nowIso,
              hb.success.pendingRuns,
              hb.success.activeRunNotice,
            );
          } else {
            state = { ...state, lastPeerContactAt: nowIso };
            yield* saveState(state);
          }
        } else {
          yield* Ref.update(consecutiveProbeFailures, (count) => count + 1);
          yield* Ref.set(cleanSyncStreak, 0);
        }
      }

      // 3. Auto-promotion check when standby has lost contact with primary past failover timeout.
      const lastContactMs = state.lastPeerContactAt ? Date.parse(state.lastPeerContactAt) : null;
      const floorMs = yield* Ref.get(silenceFloorMs);
      const probeFailures = yield* Ref.get(consecutiveProbeFailures);
      if (
        Failover.shouldAutoPromote({
          autoFailover: state !== null && state.role !== null && approved.autoFailover !== false,
          role: state.role,
          nowMs,
          lastPeerContactMs:
            lastContactMs !== null && Number.isFinite(lastContactMs) ? lastContactMs : null,
          silenceFloorMs: floorMs,
          failoverTimeoutMs,
          hasOutboundLink: hasOutbound,
          consecutiveProbeFailures: probeFailures,
          wakeJump,
        })
      ) {
        state = yield* promoteLocally(approved, state, state.epoch + 1, true);
      }

      // 4. Periodic full state sync (when outbound link exists and either primary, legacy sync, or unilateral initiator).
      const shouldInitiateFullSync =
        hasOutbound &&
        (state.role === "primary" ||
          state.role === null ||
          approved.inbound.length === 0 ||
          state.diverged);
      const lastSyncAttempt = yield* Ref.get(lastFullSyncAttemptMs);
      if (
        shouldInitiateFullSync &&
        (nowMs - lastSyncAttempt >= FULL_SYNC_INTERVAL_MS ||
          state.diverged ||
          state.lastSyncAt === null)
      ) {
        yield* Ref.set(lastFullSyncAttemptMs, nowMs);
        state = yield* lock.withPermit(performFullSync(approved, peer, state));
      }

      // 5. Optional automatic failback once preferred primary has synced cleanly and local bot is idle.
      if (
        hasOutbound &&
        Failover.shouldAutoFailback({
          autoFailback: approved.autoFailback === true,
          localId: id,
          preferredPrimaryId: state.preferredPrimaryId,
          role: state.role,
          peerConnected: peerReachableNow,
          cleanSyncStreak: yield* Ref.get(cleanSyncStreak),
          localBotIdleMs: nowMs - (yield* Ref.get(localBotIdleSinceMs)),
        })
      ) {
        yield* lock
          .withPermit(executeHandoverToPeer(approved, state))
          .pipe(Effect.catch(() => Effect.void));
      }

      // 6. Primary-only periodic git push of the bot repository.
      if (state.role === "primary" && approved.gitAutoPush !== false) {
        const pushIntervalMs =
          (approved.gitPushIntervalSeconds ?? Failover.DEFAULT_GIT_PUSH_INTERVAL_SECONDS) * 1_000;
        const prevPushMs = yield* Ref.get(lastGitPushAtMs);
        if (nowMs - prevPushMs >= pushIntervalMs) {
          yield* Ref.set(lastGitPushAtMs, nowMs);
          const pushed = yield* provideServices(GitSync.pushBotRepoIfAhead(approved.folder));
          if (pushed.status === "pushed") {
            yield* Effect.logInfo("Bot repository pushed commits", {
              aheadCount: pushed.aheadCount,
            });
            state = {
              ...state,
              lastGitPushAt: pushed.at,
              lastGitPushError: null,
              gitAheadCount: 0,
            };
            yield* saveState(state);
          } else if (pushed.status === "up-to-date") {
            if (state.gitAheadCount !== 0 || state.lastGitPushError !== null) {
              state = { ...state, lastGitPushError: null, gitAheadCount: 0 };
              yield* saveState(state);
            }
          } else if (pushed.status === "error") {
            yield* Effect.logWarning("Bot repository auto-push failed", { reason: pushed.error });
            state = {
              ...state,
              lastGitPushError: pushed.error,
              gitAheadCount: pushed.aheadCount,
            };
            yield* saveState(state);
          }
        }
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Bot sync monitor tick failed", { reason: failureKind(cause) }),
    ),
  );

  const getStatus = Effect.fn("BotSync.getStatus")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const scheduledTaskCount = yield* provideServices(ScheduledSync.countBotScheduledTasks(id));
    const approved = yield* readPolicy.pipe(Effect.orElseSucceed(() => null));
    if (!approved) {
      return Failover.buildBotSyncStatus({
        environmentId: id,
        enabled: false,
        peerLabel: null,
        state: null,
        autoFailover: true,
        autoFailback: false,
        failoverTimeoutSeconds: Failover.DEFAULT_FAILOVER_TIMEOUT_SECONDS,
        heartbeatIntervalSeconds: Failover.DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
        gitAutoPush: true,
        fencing: false,
        scheduledTaskCount,
        nowMs,
        nowIso,
      });
    }
    const state = yield* loadOrInitHaState(approved);
    const peerLink = state
      ? yield* links.get(state.peerEnvironmentId).pipe(Effect.orElseSucceed(Option.none))
      : Option.none();
    return Failover.buildBotSyncStatus({
      environmentId: id,
      enabled: true,
      peerLabel: Option.isSome(peerLink) ? peerLink.value.label : null,
      state,
      autoFailover: state !== null && state.role !== null && approved.autoFailover !== false,
      autoFailback: approved.autoFailback === true,
      failoverTimeoutSeconds:
        approved.failoverTimeoutSeconds ?? Failover.DEFAULT_FAILOVER_TIMEOUT_SECONDS,
      heartbeatIntervalSeconds:
        approved.heartbeatIntervalSeconds ?? Failover.DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
      gitAutoPush: approved.gitAutoPush !== false,
      fencing: yield* Ref.get(fencingRef),
      scheduledTaskCount,
      nowMs,
      nowIso,
    });
  }, Effect.mapError(refused));

  const probePeerFailoverSupport = Effect.fn("BotSync.probePeerFailoverSupport")(function* (
    environmentId: EnvironmentId,
  ) {
    const resolved = yield* links.resolve(environmentId).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      return resolved.failure.reason === "incompatible"
        ? "Peer needs a newer T3 Code version for automatic failover"
        : "Peer is currently unreachable";
    }
    const probe = yield* Effect.scoped(
      HttpClient.withScope(httpClient)
        .execute(HttpClientRequest.get(`${resolved.success.url}${BOT_SYNC_STATUS_ROUTE}`))
        .pipe(
          Effect.map((response) => ({
            status: response.status,
            contentType: response.headers["content-type"] ?? "",
          })),
        ),
    ).pipe(Effect.timeout("3 seconds"), Effect.result);
    if (probe._tag === "Failure") {
      return "Peer is currently unreachable";
    }
    const isJson = probe.success.contentType.toLowerCase().includes("application/json");
    if (
      isJson &&
      (probe.success.status === 401 || probe.success.status === 403 || probe.success.status === 200)
    ) {
      return null;
    }
    return "Peer needs a newer T3 Code version for automatic failover";
  });

  const listCandidates = Effect.fn("BotSync.listCandidates")(function* () {
    const approved = yield* readPolicy.pipe(Effect.orElseSucceed(() => null));
    const currentPeerId = approved ? peerOfPolicy(approved) : null;
    const all = yield* links.list.pipe(Effect.mapError(refused));
    const checked = yield* Effect.forEach(
      all,
      Effect.fn("BotSync.checkCandidate")(function* (entry) {
        const basicReason =
          entry.access !== "full-access"
            ? "Requires full-access peer link"
            : entry.status === "expired"
              ? "Peer link expired"
              : entry.status === "unreachable"
                ? "Peer is currently unreachable"
                : null;
        const ineligibleReason =
          basicReason ?? (yield* probePeerFailoverSupport(entry.environmentId));
        return {
          environmentId: entry.environmentId,
          label: entry.label,
          access: entry.access,
          status: entry.status,
          eligible: ineligibleReason === null,
          ineligibleReason,
        };
      }),
      { concurrency: "unbounded" },
    );
    const candidates = [...checked].sort((left, right) => {
      const leftCurrent = left.environmentId === currentPeerId ? 0 : 1;
      const rightCurrent = right.environmentId === currentPeerId ? 0 : 1;
      if (leftCurrent !== rightCurrent) return leftCurrent - rightCurrent;
      if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
      return 0;
    });
    return { candidates } satisfies BotSyncCandidatesResult;
  });

  const pair = Effect.fn("BotSync.pair")(
    function* (pairInput: BotSyncPairInput) {
      if (!policyAllowedByManagedLimits()) {
        return yield* new Refused({ cause: "managed policy disables bot sync" });
      }
      if (pairInput.peerEnvironmentId === id) {
        return yield* new Refused({ cause: "cannot pair environment with itself" });
      }
      const folder = yield* resolveBotRoot();
      const preferredPrimaryId = pairInput.preferredPrimaryId ?? id;
      if (preferredPrimaryId !== id && preferredPrimaryId !== pairInput.peerEnvironmentId) {
        return yield* new Refused({ cause: "preferred primary must be one of the paired hosts" });
      }
      const autoFailover = pairInput.autoFailover ?? true;
      const autoFailback = pairInput.autoFailback ?? false;
      const failoverTimeoutSeconds =
        pairInput.failoverTimeoutSeconds ?? Failover.DEFAULT_FAILOVER_TIMEOUT_SECONDS;
      const heartbeatIntervalSeconds =
        pairInput.heartbeatIntervalSeconds ?? Failover.DEFAULT_HEARTBEAT_INTERVAL_SECONDS;
      const gitAutoPush = pairInput.gitAutoPush ?? true;
      const gitPushIntervalSeconds = Failover.DEFAULT_GIT_PUSH_INTERVAL_SECONDS;

      const nonce = Hex.encode(yield* random.randomBytes(24).pipe(Effect.orDie));
      const nowMs = yield* Clock.currentTimeMillis;
      const handshake = {
        peerId: pairInput.peerEnvironmentId,
        nonce,
        expiresAtMs: nowMs + PAIR_NONCE_TTL_MS,
        inboundSessionId: null as string | null,
      };
      yield* Ref.set(pendingPairHandshake, handshake);
      const reply = yield* postToPeer(
        pairInput.peerEnvironmentId,
        {
          type: "pair-setup",
          from: id,
          to: pairInput.peerEnvironmentId,
          preferredPrimaryId,
          autoFailover,
          autoFailback,
          failoverTimeoutSeconds,
          heartbeatIntervalSeconds,
          gitAutoPush,
          gitPushIntervalSeconds,
          pairNonce: nonce,
        },
        15,
      ).pipe(Effect.ensuring(Ref.set(pendingPairHandshake, null)));

      const inbound =
        reply.bidirectional && handshake.inboundSessionId !== null
          ? [{ environmentId: pairInput.peerEnvironmentId, sessionId: handshake.inboundSessionId }]
          : [];
      const nextPolicy: Policy = {
        folder,
        outbound: [pairInput.peerEnvironmentId],
        inbound,
        preferredPrimary: preferredPrimaryId,
        autoFailover,
        autoFailback,
        failoverTimeoutSeconds,
        heartbeatIntervalSeconds,
        gitAutoPush,
        gitPushIntervalSeconds,
      };
      yield* writePolicy(nextPolicy);

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const nextState = Failover.initialHaState({
        localId: id,
        peerId: pairInput.peerEnvironmentId,
        preferredPrimaryId,
        nowIso,
      });
      yield* saveState(nextState);
      yield* pauseLocalBotSchedules(nextState.role !== "primary");
      yield* Ref.set(startupFenceDone, true);
      yield* Ref.set(fencingRef, false);
      yield* Ref.set(silenceFloorMs, nowMs);
      yield* Ref.set(consecutiveProbeFailures, 0);

      // Run an immediate initial sync so both sides are warm right after pairing.
      yield* performFullSync(nextPolicy, pairInput.peerEnvironmentId, nextState).pipe(
        Effect.ignore,
      );
      return yield* getStatus();
    },
    (effect) => lock.withPermit(effect),
    Effect.mapError(refused),
  );

  const unpair = Effect.fn("BotSync.unpair")(
    function* () {
      const approved = yield* readPolicy.pipe(Effect.orElseSucceed(() => null));
      const peer = approved ? peerOfPolicy(approved) : null;
      if (peer && approved?.outbound.includes(peer)) {
        yield* postToPeer(peer, { type: "pair-remove", from: id, to: peer }, 8).pipe(Effect.ignore);
      }
      if (yield* fs.exists(policyFile)) {
        yield* fs.remove(policyFile).pipe(Effect.ignore);
      }
      yield* Failover.removeHaState(input.stateDir).pipe(Effect.provide(services));
      yield* WorkSync.removePeerWorkSnapshots(input.stateDir).pipe(Effect.provide(services));
      yield* Ref.set(fencingRef, false);
      yield* Ref.set(consecutiveProbeFailures, 0);
      return yield* getStatus();
    },
    (effect) => lock.withPermit(effect),
    Effect.mapError(refused),
  );

  const failover = Effect.fn("BotSync.failover")(
    function* (actionInput: BotSyncFailoverInput) {
      const approved = yield* readPolicy;
      if (!approved) return yield* new Refused({ cause: "bot sync is not enabled" });
      const state = yield* loadOrInitHaState(approved);
      if (!state) return yield* new Refused({ cause: "bot sync has no paired peer" });
      if (state.role === null) {
        return yield* new Refused({
          cause: "automatic failover is not configured yet; pair with a preferred primary first",
        });
      }

      if (actionInput.action === "handover-to-peer") {
        if (state.role !== "primary") {
          return yield* new Refused({ cause: "this machine is already standby" });
        }
        yield* executeHandoverToPeer(approved, state);
        return yield* getStatus();
      }

      // action === "promote-local"
      if (state.role === "primary") {
        return yield* getStatus();
      }
      const peer = state.peerEnvironmentId;
      const nextEpoch = state.epoch + 1;
      let peerSteppedDown = false;
      if (approved.outbound.includes(peer)) {
        // Ask the peer to pause and step down cleanly first if reachable.
        const stepDownAck = yield* postToPeer(
          peer,
          {
            type: "handover",
            from: id,
            to: peer,
            folderId: Documents.digest(approved.folder),
            nextEpoch,
            nextPrimaryEnvironmentId: id,
          },
          10,
        ).pipe(Effect.result);
        if (stepDownAck._tag === "Success" && stepDownAck.success.ha?.accepted === true) {
          peerSteppedDown = true;
          yield* performFullSync(approved, peer, state).pipe(Effect.ignore);
        }
      }
      if (!peerSteppedDown && actionInput.force !== true) {
        return yield* new Refused({
          cause: "peer is unreachable; confirm forced takeover to promote locally",
        });
      }
      const latestState = (yield* loadOrInitHaState(approved)) ?? state;
      yield* promoteLocally(approved, latestState, nextEpoch, false);
      return yield* getStatus();
    },
    (effect) => lock.withPermit(effect),
    Effect.mapError(refused),
  );

  const syncNow = Effect.fn("BotSync.syncNow")(
    function* () {
      const approved = yield* readPolicy;
      if (!approved) return yield* new Refused({ cause: "bot sync is not enabled" });
      const state = yield* loadOrInitHaState(approved);
      if (!state) return yield* new Refused({ cause: "bot sync has no paired peer" });
      if (state.role === null) {
        return yield* new Refused({
          cause: "automatic failover is not configured yet; pair with a preferred primary first",
        });
      }
      const peer = state.peerEnvironmentId;
      if (!approved.outbound.includes(peer)) {
        return yield* new Refused({ cause: "sync must be initiated from the outbound peer" });
      }
      yield* performFullSync(approved, peer, state);
      return yield* getStatus();
    },
    (effect) => lock.withPermit(effect),
    Effect.mapError(refused),
  );

  if (input.autoStartMonitor !== false) {
    yield* forkParked(
      Effect.gen(function* () {
        const existing = yield* readPolicy.pipe(Effect.orElseSucceed(() => null));
        if (!existing) {
          yield* Effect.logInfo("Bot sync is not configured (bot-sync.jsonc absent)");
        }
        yield* Effect.repeat(
          runMonitorTick(),
          Schedule.spaced(`${Failover.DEFAULT_HEARTBEAT_INTERVAL_SECONDS} seconds`),
        );
      }),
    );
  }

  const getPeerWork = Effect.fn("BotSync.getPeerWork")(function* () {
    const snapshots = yield* provideServices(WorkSync.listPeerWorkSnapshots(input.stateDir));
    return { snapshots } satisfies BotSyncPeerWorkResponse;
  }, Effect.mapError(refused));

  return BotSync.of({
    accept,
    getStatus,
    getPeerWork,
    listCandidates,
    pair,
    unpair,
    failover,
    syncNow,
    runMonitorTick,
  });
});

export const layer = Layer.effect(
  BotSync,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const generators = yield* TextGenerators.TextGenerators;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const descriptor = yield* environment.getDescriptor;
    const id = descriptor.environmentId;
    return yield* make({
      stateDir: config.stateDir,
      botFolder: folders.botFolder,
      negotiate: generators.negotiateBotHandoff,
      ensureThread: ensureBotThread({
        id,
        botFolder: folders.botFolder,
        store,
        folders,
        threads,
        settings,
      }),
    });
  }),
).pipe(Layer.provide(TextGenerators.layer));

const authenticateClientScope = Effect.fn("BotSync.authenticateClientScope")(function* (
  scope: AuthEnvironmentScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth
    .authenticateHttpRequest(request)
    .pipe(Effect.mapError(() => new Refused({ cause: 401 })));
  if (!session.scopes.includes(scope)) {
    return yield* new Refused({ cause: 403 });
  }
  return session;
});

function jsonErrorResponse(error: unknown) {
  const kind = failureKind(error);
  const status =
    kind === "HTTP 401"
      ? 401
      : kind === "HTTP 403"
        ? 403
        : kind === "HTTP 409"
          ? 409
          : kind === "HTTP 400"
            ? 400
            : 400;
  return HttpServerResponse.text(JSON.stringify({ error: kind }), {
    status,
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });
}

function jsonOkResponse(body: string) {
  return HttpServerResponse.text(body, {
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });
}

function peerErrorResponse(status: number, reason: string) {
  return HttpServerResponse.text(JSON.stringify({ error: reason }), {
    status,
    contentType: "application/json",
    headers: { "cache-control": "no-store" },
  });
}

function peerRouteErrorResponse(error: unknown) {
  const reason = failureKind(error);
  if (isRefused(error)) {
    if (error.status !== undefined) {
      return peerErrorResponse(error.status, reason);
    }
    if (typeof error.cause === "number") {
      return peerErrorResponse(error.cause, reason);
    }
  }
  return peerErrorResponse(500, reason);
}

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const sync = yield* BotSync;

    const peerRoute = HttpRouter.add(
      "POST",
      BOT_SYNC_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        if (request.headers.origin !== undefined) {
          return peerErrorResponse(403, "origin not allowed");
        }
        const caller = yield* auth
          .authenticateMcpClient(request)
          .pipe(
            Effect.mapError((error) =>
              EnvironmentAuth.isServerAuthCredentialError(error)
                ? new Refused({ status: 401, cause: "unauthorized" })
                : new Refused({ status: 500, cause: error }),
            ),
          );
        if (!caller.peerLink || caller.access !== "full-access") {
          return peerErrorResponse(403, "peer link requires full-access");
        }
        const contentLength = Number(request.headers["content-length"] ?? "0");
        if (!Number.isFinite(contentLength) || contentLength > budget) {
          return peerErrorResponse(413, "payload too large");
        }
        const rawJson = yield* request.json.pipe(
          Effect.mapError(() => new Refused({ status: 400, cause: "invalid request json" })),
        );
        const input = yield* decodeRequest(rawJson).pipe(
          Effect.mapError(() => new Refused({ status: 400, cause: "invalid request payload" })),
        );
        const output = yield* sync.accept(caller, input);
        const body = yield* encodeResponse(output);
        if (Buffer.byteLength(body) > budget) {
          return peerErrorResponse(413, "response too large");
        }
        return HttpServerResponse.text(body, {
          contentType: "application/json",
          headers: {
            "cache-control": "no-store",
            ...(caller.linkExpiresAt
              ? {
                  [McpInvocationContext.LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(
                    caller.linkExpiresAt,
                  ),
                }
              : {}),
          },
        });
      }).pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(budget)),
        Effect.catch((error) => Effect.succeed(peerRouteErrorResponse(error))),
      ),
    );

    const statusRoute = HttpRouter.add(
      "GET",
      BOT_SYNC_STATUS_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthOrchestrationReadScope);
        const status = yield* sync.getStatus();
        return jsonOkResponse(yield* encodeStatus(status));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    const peerWorkRoute = HttpRouter.add(
      "GET",
      BOT_SYNC_PEER_WORK_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthOrchestrationReadScope);
        const peerWork = yield* sync.getPeerWork();
        return jsonOkResponse(yield* encodePeerWork(peerWork));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    const candidatesRoute = HttpRouter.add(
      "GET",
      BOT_SYNC_CANDIDATES_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthAccessReadScope);
        const result = yield* sync.listCandidates();
        return jsonOkResponse(yield* encodeCandidates(result));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    const pairRoute = HttpRouter.add(
      "POST",
      BOT_SYNC_PAIR_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthAccessWriteScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* request.json.pipe(
          Effect.flatMap(decodePairInput),
          Effect.mapError(() => new Refused({ cause: 400 })),
        );
        const status = yield* sync.pair(input);
        return jsonOkResponse(yield* encodeStatus(status));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    const unpairRoute = HttpRouter.add(
      "POST",
      BOT_SYNC_UNPAIR_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthAccessWriteScope);
        const status = yield* sync.unpair();
        return jsonOkResponse(yield* encodeStatus(status));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    const failoverRoute = HttpRouter.add(
      "POST",
      BOT_SYNC_FAILOVER_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthOrchestrationOperateScope);
        const request = yield* HttpServerRequest.HttpServerRequest;
        const input = yield* request.json.pipe(
          Effect.flatMap(decodeFailoverInput),
          Effect.mapError(() => new Refused({ cause: 400 })),
        );
        const status = yield* sync.failover(input);
        return jsonOkResponse(yield* encodeStatus(status));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    const syncNowRoute = HttpRouter.add(
      "POST",
      BOT_SYNC_SYNC_NOW_ROUTE,
      Effect.gen(function* () {
        yield* authenticateClientScope(AuthOrchestrationOperateScope);
        const status = yield* sync.syncNow();
        return jsonOkResponse(yield* encodeStatus(status));
      }).pipe(Effect.catch((error) => Effect.succeed(jsonErrorResponse(error)))),
    );

    return Layer.mergeAll(
      peerRoute,
      statusRoute,
      peerWorkRoute,
      candidatesRoute,
      pairRoute,
      unpairRoute,
      failoverRoute,
      syncNowRoute,
    );
  }),
);
