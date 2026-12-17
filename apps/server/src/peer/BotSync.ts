import {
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
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as Documents from "./botDocuments.ts";

const budget = 8 * 1024 * 1024;
const Policy = Schema.Struct({
  folder: Schema.String,
  outbound: Schema.Array(EnvironmentId),
  inbound: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, sessionId: Schema.String })),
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
}) {
  const { id, dir, root } = input;
  const threadId = botThreadId(id);
  const folderId = Documents.digest(root);
  const path = yield* Path.Path;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const commands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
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
      )
        excluded.add(item.runId);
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
      )
        return [];
      const role = item.type === "user_message" ? "user" : "assistant";
      const createdAt = DateTime.formatIso(item.startedAt ?? item.updatedAt);
      const sourceId = item.messageId.startsWith(threadId + ":")
        ? item.messageId.slice(threadId.length + 1)
        : item.messageId;
      const key = item.id.startsWith("bot-sync:")
        ? item.id.slice(-64)
        : Documents.digest(JSON.stringify([sourceId, role, createdAt, item.text]));
      return [{ key, role, createdAt, text: item.text }];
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
    )
      return yield* new Refused();
    if (!(yield* store.getThreadShell(threadId))) yield* input.ensureThread;
    yield* commands.withLock(
      threadId,
      Effect.gen(function* () {
        const existing = new Set((yield* messages()).map((row) => row.key));
        const events = rows.flatMap((message, index) => {
          if (existing.has(message.key)) return [];
          existing.add(message.key);
          return importedMessageEvents({
            prefix: `bot-sync:${botThreadId(from)}`,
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
  const receive = Effect.fn("BotSync.receive")(function* (request: BotSyncRequest) {
    if (request.to !== id || request.from === id) return yield* new Refused();
    const address = { from: id, to: request.from, folderId };
    if (request.type === "apply") {
      if (request.folderId !== folderId) return yield* new Refused();
      yield* append(request.from, request.messages);
      yield* commands.withLock(
        threadId,
        idle().pipe(
          Effect.andThen(fileOperation(() => Documents.apply(root, dir, request.changes))),
        ),
      );
      return { ...address, known: [], messages: [], files: [], blocked: [] };
    }
    const rows = yield* messages();
    const { files, blocked } = yield* fileOperation(() => Documents.scan(root));
    const hashes = new Map(request.files.map((file) => [file.path, file.hash]));
    let remaining = budget / 2;
    return {
      ...address,
      blocked,
      known: rows.map((row) => row.key),
      messages: page(rows, request.known),
      files: files.map((doc) => {
        const metadata = { path: doc.path, hash: doc.hash };
        if (doc.hash === hashes.get(doc.path)) return metadata;
        const size = Buffer.byteLength(JSON.stringify(doc));
        if (size > remaining) return metadata;
        remaining -= size;
        return doc;
      }),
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
      Effect.timeout("20 seconds"),
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(budget)),
    );
    const rows = yield* messages();
    const local = yield* fileOperation(() => Documents.scan(root));
    const remote = yield* post({
      type: "compare",
      from: id,
      to,
      known: rows.map((row) => row.key),
      files: local.files.map(({ path, hash }) => ({ path, hash })),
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
    if (outgoing.length)
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: outgoing,
        changes: [],
      });
    for (const change of plan.push)
      yield* post({
        type: "apply",
        from: id,
        to,
        folderId: remote.folderId,
        messages: [],
        changes: [change],
      });
    yield* commands.withLock(
      threadId,
      idle().pipe(
        Effect.andThen(
          fileOperation(async () => {
            await Documents.apply(root, dir, plan.pull);
            if (
              plan.next.size !== base.size ||
              [...plan.next].some(([name, hash]) => base.get(name) !== hash)
            )
              await Documents.saveBase(baseFile, plan.next);
          }),
        ),
      ),
    );
  });
  return { receive, sync };
});

export const make = Effect.fn("BotSync.make")(function* (input: {
  stateDir: string;
  botFolder: Effect.Effect<Option.Option<string>>;
  ensureThread: Effect.Effect<void, Refused>;
}) {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const id = yield* environment.getEnvironmentId;
  const lock = yield* Semaphore.make(1);
  const policyFile = path.join(input.stateDir, "bot-sync.jsonc");
  const policy = Effect.gen(function* () {
    const limits = settings.managedPolicy?.limits;
    if (
      limits?.linkedEnvironments === false ||
      (limits?.maxRuntimeMode && limits.maxRuntimeMode !== "full-access") ||
      !(yield* fs.exists(policyFile))
    )
      return;
    const errors: ParseError[] = [];
    const parsed: unknown = parse(yield* fs.readFileString(policyFile), errors);
    if (errors.length) return yield* new Refused();
    const approved = yield* decodePolicy(parsed);
    if (approved.inbound.length + approved.outbound.length > 1) return yield* new Refused();
    return approved;
  });
  const open = Effect.fn("BotSync.open")(function* (folder: string) {
    const root = yield* input.botFolder;
    if (
      Option.isNone(root) ||
      root.value !== folder ||
      path.dirname(folder) === folder ||
      folder === input.stateDir ||
      folder.startsWith(input.stateDir + path.sep) ||
      input.stateDir.startsWith(folder + path.sep)
    )
      return yield* new Refused();
    if (!(yield* fs.exists(folder))) return yield* new Refused();
    if ((yield* fs.realPath(folder)) !== folder) return yield* new Refused();
    return yield* makeReplica({
      id,
      root: folder,
      dir: input.stateDir,
      ensureThread: input.ensureThread,
    });
  });
  const services = yield* Effect.context<
    | ProjectionStore.ProjectionStoreV2
    | EventSink.EventSinkV2
    | ThreadCommandExecutor.ThreadCommandExecutor
    | Path.Path
  >();
  const accept = Effect.fn("BotSync.accept")(
    function* (caller: EnvironmentAuth.McpClientSession, request: BotSyncRequest) {
      const config = yield* policy;
      if (
        !config?.inbound.some(
          (entry) => entry.environmentId === request.from && entry.sessionId === caller.sessionId,
        )
      )
        return yield* new Refused();
      const replica = yield* open(config.folder).pipe(Effect.provide(services));
      return yield* replica.receive(request).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Bot sync could not process peer changes", {
            reason: failureKind(error),
          }),
        ),
      );
    },
    lock.withPermit,
    Effect.mapError(refused),
  );
  const poll = Effect.gen(function* () {
    const approved = yield* policy;
    const peer = approved?.outbound[0];
    if (!approved || !peer) return;
    const replica = yield* open(approved.folder);
    yield* replica.sync(peer).pipe(
      Effect.catch((error) => {
        const reason = failureKind(error);
        if (reason === "unreachable" || reason === "HTTP 409")
          return Effect.logDebug("Bot sync deferred", { peer, reason });
        return Effect.logWarning("Bot sync failed", { peer, reason });
      }),
    );
  }).pipe(Effect.catchCause(() => Effect.logWarning("Cannot read bot sync policy or folder")));
  yield* forkParked(Effect.repeat(poll, Schedule.spaced("30 seconds")));
  return BotSync.of({ accept });
});
export const layer = Layer.effect(
  BotSync,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const id = yield* environment.getEnvironmentId;
    return yield* make({
      stateDir: config.stateDir,
      botFolder: folders.botFolder,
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
);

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
        if (!caller.peerLink || caller.access !== "full-access")
          return HttpServerResponse.empty({ status: 403 });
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
