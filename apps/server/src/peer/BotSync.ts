import {
  BOT_SQLITE_PATH,
  BOT_SYNC_ROUTE,
  BotSyncRequest,
  BotSyncResult,
  CommandId,
  DEFAULT_MODEL,
  EnvironmentId,
  ProviderInstanceId,
  PeerLinkError,
  botThreadId,
  type BotMessage,
  type BotProposal,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  HttpClient,
  HttpClientRequest,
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
import * as PeerLinks from "./PeerLinks.ts";
import * as Negotiation from "./BotNegotiation.ts";
import * as Documents from "./botDocuments.ts";
import * as GitSync from "./botGitSync.ts";
import * as ScheduledSync from "./botScheduledSync.ts";
import * as SqliteSnapshot from "./botSqliteSnapshot.ts";

const budget = 8 * 1024 * 1024;
const DEFAULT_GIT_PUSH_INTERVAL_MS = 5 * 60 * 1000;

const Policy = Schema.Struct({
  folder: Schema.String,
  outbound: Schema.Array(EnvironmentId),
  inbound: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, sessionId: Schema.String })),
  gitAutoPush: Schema.optionalKey(Schema.Boolean),
  gitPushIntervalSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86_400 })),
  ),
});

export class Refused extends Schema.TaggedError<Refused>()("BotSyncRefused", {
  cause: Schema.optional(Schema.Defect()),
}) {}

export class BotSync extends Context.Service<
  BotSync,
  {
    readonly accept: (
      caller: EnvironmentAuth.McpClientSession,
      request: BotSyncRequest,
    ) => Effect.Effect<BotSyncResult, Refused>;
  }
>()("t3/peer/BotSync") {}

const decodePolicy = Schema.decodeUnknownEffect(Policy);
const decodeRequest = Schema.decodeUnknownEffect(BotSyncRequest);
const decodeResponse = Schema.decodeUnknownEffect(BotSyncResult);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(BotSyncRequest));
const encodeResponse = Schema.encodeEffect(Schema.fromJsonString(BotSyncResult));
const refused = (cause: unknown) => new Refused({ cause });
const isLinkError = Schema.is(PeerLinkError);
const isRefused = Schema.is(Refused);

const failureKind = (error: unknown): string => {
  if (isLinkError(error)) return error.reason;
  if (isRefused(error)) {
    if (typeof error.cause === "number") return "HTTP " + error.cause;
    if (error.cause !== undefined) return failureKind(error.cause);
    return "not approved or folder unavailable";
  }
  if (error instanceof Error) return error.name;
  return "sync failed";
};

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

export const makeReplica = Effect.fn("BotSync.makeReplica")(function* (input: {
  id: EnvironmentId;
  dir: string;
  root: string;
  ensureThread: Effect.Effect<void, Refused>;
  negotiate: Negotiation.Negotiate;
  isPrimary?: boolean;
}) {
  const { id, dir, root } = input;
  const isPrimary = input.isPrimary ?? true;
  const threadId = botThreadId(id);
  const negotiation = yield* Negotiation.make(dir, id, input.negotiate);
  const folderId = Documents.digest(root);
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const commands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const provideReplicaCore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, store),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const idle = Effect.fn("BotSync.idle")(function* () {
    const shell = yield* store.getThreadShell(threadId);
    if (!shell) return false;
    if (shell.activeRunId !== null) return yield* new Refused({ cause: 409 });
    if (shell.deletedAt !== null || shell.worktreePath !== root) return yield* new Refused();
    return true;
  });

  const messages = Effect.fn("BotSync.messages")(function* () {
    if (!(yield* idle())) return [];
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
      return yield* new Refused();
    }
    if (!(yield* store.getThreadShell(threadId))) yield* input.ensureThread;
    yield* commands.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = new Set((yield* messages()).map((row) => row.key));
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
    request: BotSyncRequest,
  ): Effect.fn.Return<BotSyncResult, Error> {
    if (request.to !== id || request.from === id) return yield* new Refused();
    const address = { from: id, to: request.from, folderId };
    const empty = { ...address, known: [], messages: [], files: [], blocked: [] };

    if (request.type === "review") {
      const { from, key, round, proposal } = request;
      if (request.folderId !== folderId || (proposal && !Negotiation.safeProposal(proposal))) {
        return yield* new Refused();
      }
      const rows = yield* messages();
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
      if (request.folderId !== folderId) return yield* new Refused();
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
                      : { expectedHash: request.sqliteExpectedHash },
                  );
                }
              }),
            ),
          ),
        );
      }
      if (request.scheduledTasks && request.scheduledTasks.length > 0) {
        // Inbound receiver stays standby-paused so synced scheduled tasks never run on both hosts.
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
      return empty;
    }

    const rows = yield* messages();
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
      }),
    );
    const { pendingRuns, activeRunNotice } = yield* provideReplicaCore(
      ScheduledSync.readBotPendingRuns(id),
    );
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
    };
  });

  const sync = Effect.fn("BotSync.sync")(function* (to: EnvironmentId) {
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
        if (response.status !== 200) return yield* new Refused({ cause: response.status });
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

    const rows = yield* messages();
    const local = yield* fileOperation(() => Documents.scan(root));
    const localSqliteMeta = yield* fileOperation(() =>
      SqliteSnapshot.snapshotSqlite(root, dir, { includePayload: false }),
    );
    const localTasks = yield* provideReplicaCore(
      ScheduledSync.exportBotScheduledTasks({
        id,
        stateDir: dir,
        isPrimary,
      }),
    );
    const { pendingRuns, activeRunNotice } = yield* provideReplicaCore(
      ScheduledSync.readBotPendingRuns(id),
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
    });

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
        ),
      catch: refused,
    });

    // Reconcile workspace/bot.sqlite via the same 3-way base digest.
    const baseSqliteHash = base.get(BOT_SQLITE_PATH);
    const localSqliteHash = localSqliteMeta?.hash ?? null;
    const remoteSqlite = remote.sqlite ?? null;
    const remoteSqliteHash = remoteSqlite?.hash ?? null;
    let sqliteAction: "none" | "push" | "pull" = "none";
    let sqliteDiverged = false;
    if (localSqliteHash === remoteSqliteHash) {
      if (localSqliteHash !== null) plan.next.set(BOT_SQLITE_PATH, localSqliteHash);
    } else if (
      localSqliteHash !== null &&
      (remoteSqliteHash === (baseSqliteHash ?? null) || remoteSqliteHash === null)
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
      "three-way",
    );

    if (outgoing.length) {
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: outgoing,
        changes: [],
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
      });
    }

    yield* commands.withLock(
      threadId,
      idle().pipe(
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

    if (taskPlan.pull.length > 0) {
      yield* provideReplicaCore(
        ScheduledSync.applyBotScheduledTasks({
          id,
          stateDir: dir,
          entries: taskPlan.pull,
          activateEnabled: isPrimary,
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

  return { receive, sync };
});

export const make = Effect.fn("BotSync.make")(function* (input: {
  stateDir: string;
  botFolder: Effect.Effect<Option.Option<string>>;
  ensureThread: Effect.Effect<void, Refused>;
  negotiate: Negotiation.Negotiate;
}) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = yield* environment.getEnvironmentId;
  const lock = yield* Semaphore.make(1);
  const reviewing = yield* Semaphore.make(1);
  const lastGitPushAtMs = yield* Ref.make(0);
  const policyFile = path.join(input.stateDir, "bot-sync.jsonc");

  const policy = Effect.gen(function* () {
    const limits = settings.managedPolicy?.limits;
    if (
      limits?.linkedEnvironments === false ||
      (limits?.maxRuntimeMode && limits.maxRuntimeMode !== "full-access") ||
      !(yield* fs.exists(policyFile))
    ) {
      return;
    }
    const errors: ParseError[] = [];
    const parsed: unknown = parse(yield* fs.readFileString(policyFile), errors);
    if (errors.length) return yield* new Refused();
    const approved = yield* decodePolicy(parsed);
    const distinctPeers = new Set([
      ...approved.outbound,
      ...approved.inbound.map((entry) => entry.environmentId),
    ]);
    if (approved.outbound.length > 1 || approved.inbound.length > 1 || distinctPeers.size > 1) {
      return yield* new Refused();
    }
    return approved;
  });

  const open = Effect.fn("BotSync.open")(function* (folder: string, isPrimary: boolean) {
    const root = yield* input.botFolder;
    if (
      Option.isNone(root) ||
      root.value !== folder ||
      path.dirname(folder) === folder ||
      folder === input.stateDir ||
      folder.startsWith(input.stateDir + path.sep) ||
      input.stateDir.startsWith(folder + path.sep)
    ) {
      return yield* new Refused();
    }
    if (!(yield* fs.exists(folder))) return yield* new Refused();
    if ((yield* fs.realPath(folder)) !== folder) return yield* new Refused();
    return yield* makeReplica({
      id,
      root: folder,
      dir: input.stateDir,
      ensureThread: input.ensureThread,
      negotiate: input.negotiate,
      isPrimary,
    });
  });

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
    const withBase = effect.pipe(Effect.provide(services));
    const withScheduled = Option.isSome(optionalScheduled)
      ? withBase.pipe(
          Effect.provideService(ScheduledTaskService.ScheduledTaskService, optionalScheduled.value),
        )
      : withBase;
    const withFolders = Option.isSome(optionalFolders)
      ? withScheduled.pipe(
          Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, optionalFolders.value),
        )
      : withScheduled;
    return Option.isSome(optionalRunner)
      ? withFolders.pipe(Effect.provideService(ProcessRunner.ProcessRunner, optionalRunner.value))
      : withFolders;
  };

  const accept = Effect.fn("BotSync.accept")(
    function* (caller: EnvironmentAuth.McpClientSession, request: BotSyncRequest) {
      const config = yield* policy;
      if (
        !config?.inbound.some(
          (entry) => entry.environmentId === request.from && entry.sessionId === caller.sessionId,
        )
      ) {
        return yield* new Refused();
      }
      const replica = yield* provideServices(open(config.folder, false));
      return yield* provideServices(replica.receive(request)).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Bot sync could not process peer changes", {
            reason: failureKind(error),
          }),
        ),
      );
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
        : lock.withPermit(effect),
    Effect.mapError(refused),
  );

  const poll = Effect.gen(function* () {
    const approved = yield* policy;
    const peer = approved?.outbound[0];
    if (!approved || !peer) return;
    const replica = yield* open(approved.folder, true);
    yield* replica.sync(peer).pipe(
      Effect.catch((error) => {
        const reason = failureKind(error);
        if (reason === "unreachable" || reason === "HTTP 409") {
          return Effect.logDebug("Bot sync deferred", { peer, reason });
        }
        return Effect.logWarning("Bot sync failed", { peer, reason });
      }),
    );
    if (approved.gitAutoPush !== false) {
      const nowMs = yield* Clock.currentTimeMillis;
      const intervalMs =
        (approved.gitPushIntervalSeconds ?? DEFAULT_GIT_PUSH_INTERVAL_MS / 1000) * 1000;
      const prevMs = yield* Ref.get(lastGitPushAtMs);
      if (nowMs - prevMs >= intervalMs) {
        yield* Ref.set(lastGitPushAtMs, nowMs);
        const pushed = yield* GitSync.pushBotRepoIfAhead(approved.folder);
        if (pushed.status === "pushed") {
          yield* Effect.logInfo("Bot repository pushed commits", { aheadCount: pushed.aheadCount });
        } else if (pushed.status === "error") {
          yield* Effect.logWarning("Bot repository auto-push failed", { reason: pushed.error });
        }
      }
    }
  }).pipe(Effect.catchCause(() => Effect.logWarning("Cannot read bot sync policy or folder")));

  yield* forkParked(Effect.repeat(poll, Schedule.spaced("30 seconds")));
  return BotSync.of({ accept });
});

export const layer = Layer.effect(
  BotSync,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const generators = yield* TextGenerators.TextGenerators;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const id = yield* environment.getEnvironmentId;
    return yield* make({
      stateDir: config.stateDir,
      botFolder: folders.botFolder,
      negotiate: generators.negotiateBotHandoff,
      ensureThread: Effect.gen(function* () {
        const { projectId } = yield* folders.ensureScratchProject;
        const current = yield* settings.getSettings;
        const root = yield* folders.botFolder;
        if (Option.isNone(root)) return yield* new Refused();
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`bot-sync:create:${id}`),
          threadId: botThreadId(id),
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
      }).pipe(Effect.mapError(refused)),
    });
  }),
).pipe(Layer.provide(TextGenerators.layer));

export const route = Layer.unwrap(
  Effect.gen(function* () {
    const sync = yield* BotSync;
    return HttpRouter.add(
      "POST",
      BOT_SYNC_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
        const caller = yield* auth.authenticateMcpClient(request);
        if (!caller.peerLink || caller.access !== "full-access") {
          return HttpServerResponse.empty({ status: 403 });
        }
        const input = yield* decodeRequest(yield* request.json);
        const output = yield* sync.accept(caller, input);
        const body = yield* encodeResponse(output);
        if (Buffer.byteLength(body) > budget) return HttpServerResponse.empty({ status: 413 });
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
        Effect.catch((error) =>
          Effect.succeed(
            HttpServerResponse.empty({ status: failureKind(error) === "HTTP 409" ? 409 : 403 }),
          ),
        ),
      ),
    );
  }),
);
