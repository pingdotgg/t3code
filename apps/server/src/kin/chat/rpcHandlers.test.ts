import * as NodeURL from "node:url";
import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { kinHostDependencies } from "../lead/layer.testkit.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Hub from "./KinChatHub.ts";
import * as Service from "./KinChatService.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  type AuthEnvironmentScope,
  AuthKinChatScope,
  AuthSessionId,
  AuthSettingsWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  KinChatError,
  kinAccessAllows,
  kinRpcAccess,
  KinMemberId,
  KinPersonId,
  KinTaskCardState,
  KinWidgetId,
  KinWaitingId,
  AuthStandardClientScopes,
  KinAgentId,
  KinWakeupId,
  KinChatId,
  KinMessageId,
  KinChatAndBudgetRpcs,
  KinFilesRpcs,
  KinOrgId,
  ProviderInstanceId,
  ThreadId,
  RpcScopeAuthorization,
  WsRpcGroup,
  WS_METHODS,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as Kin from "../layer.ts";
import * as Chat from "./layer.ts";
import { KinIdentity } from "./KinIdentity.ts";
import { KinChatService } from "./KinChatService.ts";
import * as Repository from "./KinChatRepository.ts";
import * as Presence from "../reply/KinPresence.ts";
import { decodeKinAfterAccess, makeKinHandlers, servedGroup } from "../rpcHandlers.ts";

const decodeTaskState = Schema.decodeEffect(KinTaskCardState);

const session = {
  sessionId: AuthSessionId.make("owner-session"),
  subject: "browser",
  method: "browser-session-cookie" as const,
  scopes: AuthStandardClientScopes,
};
const configured = ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_ENABLED: true }));
const root = Kin.layer.pipe(
  Layer.provideMerge(kinHostDependencies),
  Layer.provideMerge(Chat.layer),
  Layer.provide(configured),
);
const probe = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"], typeof WS_METHODS.serverProbe> =>
      tag !== WS_METHODS.serverProbe,
  ),
);
const group = RpcGroup.make(...KinChatAndBudgetRpcs, ...probe.requests.values()).middleware(
  RpcScopeAuthorization,
);
const seed = Effect.gen(function* () {
  const context = yield* Effect.context<
    KinIdentity | KinChatService | Repository.KinChatRepository | Hub.KinChatHub
  >();
  const identity = Context.get(context, KinIdentity);
  const chat = Context.get(context, KinChatService);
  const repo = Context.get(context, Repository.KinChatRepository);
  yield* pairSession(session.sessionId);
  const person = (yield* identity.resolve(session))[0];
  assert.isDefined(person);
  const agentId = KinAgentId.make("lead");
  yield* repo.insertAgent({
    ...person,
    agentId,
    ownerPersonId: person.personId,
    displayName: "Lead",
    role: "lead",
    createdAt: "1970-01-01T00:00:00.000Z",
  });
  const direct = yield* chat.createDirect(person, { ...person, agentId });
  return { identity, chat, repo, person, direct, context, agentId };
});

// A client that sends whatever it is handed, as a raw socket can.
const rawGroup = RpcGroup.make(
  ...Array.from(group.requests.values(), (rpc) => rpc.setPayload(Schema.Unknown)),
);
/** A real socket server built as `ws.ts` builds it, and a raw client on it. */
const serveRaw = (
  handlers: Effect.Success<ReturnType<typeof makeKinHandlers>>,
  scopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes,
) =>
  Effect.gen(function* () {
    const wire = decodeKinAfterAccess(group);
    const route = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add("GET", "/ws", yield* RpcServer.toHttpEffectWebsocket(wire));
      }),
    ).pipe(
      Layer.provide(wire.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) })),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(RpcAuthorization.layer(scopes)),
    );
    const server = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected an internet socket");
    const transport = yield* Layer.build(
      RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(NodeSocket.layerWebSocket(`ws://127.0.0.1:${address.port}/ws`)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
    return yield* RpcClient.make(rawGroup).pipe(Effect.provide(transport));
  });

// Files lands dark: off, its methods are not in the socket's group, so each answers as a method
// no host has, with or without the chat grant, and whatever its payload.
const nowhere = Rpc.make("kin.nowhere.here", { payload: Schema.Unknown });
const withFiles = RpcGroup.make(
  ...KinChatAndBudgetRpcs,
  ...KinFilesRpcs,
  ...probe.requests.values(),
).middleware(RpcScopeAuthorization);
it.effect(
  "with Files dark, each Files method answers exactly as a method the host doesn't have",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const handlers = yield* makeKinHandlers(session);
      const wire = servedGroup(decodeKinAfterAccess(withFiles), false);
      const answers: Array<string> = [];
      for (const scopes of [AuthStandardClientScopes, []]) {
        const route = Layer.effectDiscard(
          Effect.gen(function* () {
            const router = yield* HttpRouter.HttpRouter;
            yield* router.add("GET", "/ws", yield* RpcServer.toHttpEffectWebsocket(wire));
          }),
        ).pipe(
          Layer.provide(wire.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) })),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(RpcAuthorization.layer(scopes)),
        );
        const server = yield* Layer.build(
          HttpRouter.serve(route, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const address = Context.get(server, HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return assert.fail("Expected an internet socket");
        const transport = yield* Layer.build(
          RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
            Layer.provide(NodeSocket.layerWebSocket(`ws://127.0.0.1:${address.port}/ws`)),
            Layer.provide(RpcSerialization.layerJson),
          ),
        );
        const client = yield* RpcClient.make(
          RpcGroup.make(
            ...Array.from(withFiles.requests.values(), (rpc) => rpc.setPayload(Schema.Unknown)),
            nowhere,
          ),
        ).pipe(Effect.provide(transport));
        const said = (tag: string, exit: Exit.Exit<unknown, unknown>) =>
          Exit.isFailure(exit) && Exit.hasDies(exit)
            ? String(Cause.squash(exit.cause)).replace(tag, "<tag>")
            : `answered: ${tag}`;
        answers.push(
          said("kin.nowhere.here", yield* Effect.exit(client["kin.nowhere.here"]({}))),
          said("kin.files.list", yield* Effect.exit(client["kin.files.list"]({ orgId: "org" }))),
          said("kin.files.undo", yield* Effect.exit(client["kin.files.undo"](42))),
          said(
            "kin.files.subscribe",
            yield* Effect.exit(Stream.runHead(client["kin.files.subscribe"]({ orgId: "org" }))),
          ),
        );
      }
      assert.deepStrictEqual(answers, Array(8).fill("Unknown request tag: <tag>"));
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

// With Files dark, a send reads exactly as on a host without Files, file mentions included.
it.effect(
  "P4-R1a. with Files dark, a send's file mentions are answered as on a host without Files",
  () =>
    Effect.gen(function* () {
      const { direct } = yield* seed;
      const owner = yield* serveRaw(yield* makeKinHandlers(session));
      const sent = yield* Effect.exit(
        owner["kin.messages.send"]({
          chatId: direct.chatId,
          clientMessageId: "dark-mention",
          body: "Hello",
          fileRefs: [{ id: "not-a-file" }],
        }),
      );
      assert.strictEqual(
        Exit.isSuccess(sent) ? sent.value.body : Cause.pretty(sent.cause),
        "Hello",
      );
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);
it.effect(
  "P4-R1b. with Files dark, a blank send is refused alike with or without a file mention",
  () =>
    Effect.gen(function* () {
      const { direct } = yield* seed;
      const owner = yield* serveRaw(yield* makeKinHandlers(session));
      const refusalOf = (exit: Exit.Exit<unknown, unknown>) =>
        Exit.isSuccess(exit) ? "sent" : Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      const blank = refusalOf(
        yield* Effect.exit(
          owner["kin.messages.send"]({
            chatId: direct.chatId,
            clientMessageId: "dark-a",
            body: " ",
          }),
        ),
      );
      const blankWithFile = refusalOf(
        yield* Effect.exit(
          owner["kin.messages.send"]({
            chatId: direct.chatId,
            clientMessageId: "dark-b",
            body: " ",
            fileRefs: [{ id: "F-1234567890" }],
          }),
        ),
      );
      assert.deepStrictEqual(blankWithFile, blank);
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

// The Mac's narrow check: with Files dark, a mention stored while it was on reads as none.
it.effect(
  "A2. dark history leaves out a mention stored while Files was on, and keeps it stored",
  () =>
    Effect.gen(function* () {
      const { direct, person } = yield* seed;
      const chat = yield* serveRaw(yield* makeKinHandlers(session));
      const sql = yield* SqlClient.SqlClient;
      const sent = yield* chat["kin.messages.send"]({
        chatId: direct.chatId,
        clientMessageId: "history-fixture",
        body: "Review",
      });
      // Invented row in the form a previously enabled host leaves it.
      yield* sql`UPDATE kin_messages SET file_refs_json = '[{"id":"F-1"}]'
      WHERE message_id = ${sent.messageId}`;
      yield* sql`INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key,
        disk_name, disk_key, audience, created_at, changed_at, changed_by_kind)
      VALUES (${person.orgId}, 'F-2', 1, 'folder', NULL, '', '', '', '', 'team', 0, 0, 'system'),
        (${person.orgId}, 'F-1', 2, 'file', 'F-2', 'Review.txt', 'review.txt', 'Review.txt',
          'review.txt', NULL, 0, 0, 'system')`;
      const page = yield* chat["kin.chat.history"]({
        chatId: direct.chatId,
        beforeSeq: sent.seq + 1,
        limit: 10,
      });
      const observed = page.messages.find((message) => message.messageId === sent.messageId);
      assert.isDefined(observed);
      assert.deepStrictEqual(
        { fileRefs: observed?.fileRefs, files: observed?.files },
        { fileRefs: undefined, files: undefined },
      );
      const [stored] = yield* sql<{ refs: string | null }>`SELECT file_refs_json AS refs
      FROM kin_messages WHERE message_id = ${sent.messageId}`;
      assert.strictEqual(stored?.refs, '[{"id":"F-1"}]');
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("refuses bad input plainly over the wire, and only after the access check", () =>
  Effect.gen(function* () {
    const { direct, person } = yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES ('meera', ${person.orgId}, 'meera', 'Meera', '1970-01-01T00:00:00.000Z', 'member')`;
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const identity = Context.get(services, KinIdentity);
    const asMember = Effect.provideService(Kin.KinServer, {
      ...kin,
      services: Option.some(
        Context.add(services, KinIdentity, {
          ...identity,
          resolve: () =>
            Effect.succeed([
              { _tag: "person", orgId: person.orgId, personId: KinPersonId.make("meera") },
            ]),
        }),
      ),
    });
    const owner = yield* serveRaw(yield* makeKinHandlers(session));
    const member = yield* serveRaw(yield* makeKinHandlers(session).pipe(asMember));
    // Each is a typed refusal the client decodes, never a `Die` naming the schema's keys.
    const refusal = (exit: Exit.Exit<unknown, unknown>) => {
      if (Exit.isSuccess(exit)) return assert.fail("Expected a refusal");
      const failure = Cause.findErrorOption(exit.cause);
      if (Option.isNone(failure))
        return assert.fail(`Expected a typed error: ${Cause.pretty(exit.cause)}`);
      return failure.value;
    };
    const unreadable = {
      _tag: "EnvironmentAuthorizationError",
      message: "Avalon Flow couldn't read that request.",
    };
    for (const client of [owner, member]) {
      const exits = yield* Effect.all([
        Effect.exit(client["kin.leads.list"]({})),
        Effect.exit(
          client["kin.messages.send"]({ chatId: direct.chatId, clientMessageId: "bad", body: 42 }),
        ),
        Effect.exit(client["kin.chat.history"]({ chatId: direct.chatId, beforeSeq: 0, limit: 10 })),
      ]);
      for (const exit of exits) assert.include(refusal(exit), unreadable);
      const stream = client["kin.chat.subscribe"]({ chatId: direct.chatId, afterSeq: "x" });
      assert.include(refusal(yield* Effect.exit(Stream.runHead(stream))), unreadable);
    }
    // A call its caller may not make, by role or by scope, gets the same refusal whatever its payload.
    const unscoped = yield* serveRaw(yield* makeKinHandlers(session), [AuthOrchestrationReadScope]);
    for (const [client, message] of [
      [member, "Only the owner or a co-owner can do that."],
      [unscoped, undefined],
    ] as const) {
      const malformed = refusal(yield* Effect.exit(client["kin.budget.get"]({})));
      const wellFormed = refusal(
        yield* Effect.exit(client["kin.budget.get"]({ orgId: person.orgId })),
      );
      assert.deepStrictEqual(malformed, wellFormed);
      assert.include(wellFormed, { _tag: "EnvironmentAuthorizationError" });
      if (message === undefined) assert.notInclude(wellFormed, unreadable);
      else assert.include(wellFormed, { message });
    }
    // Valid calls answer as they always have.
    assert.isArray((yield* owner["kin.leads.list"]({ orgId: person.orgId })).leads);
    const sent = yield* owner["kin.messages.send"]({
      chatId: direct.chatId,
      clientMessageId: "good",
      body: "Hello",
    });
    assert.strictEqual(sent.body, "Hello");
    const history = yield* owner["kin.chat.history"]({
      chatId: direct.chatId,
      beforeSeq: sent.seq + 1,
      limit: 10,
    });
    assert.deepStrictEqual(
      history.messages.map((message) => message.body),
      ["Hello"],
    );
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

type Refused =
  | Effect.Effect<unknown, EnvironmentAuthorizationError>
  | Stream.Stream<unknown, EnvironmentAuthorizationError>;
it.effect("reads no part of a denied request's payload, unary or streamed", () =>
  Effect.gen(function* () {
    const { person } = yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
      VALUES ('meera', ${person.orgId}, 'meera', 'Meera', '1970-01-01T00:00:00.000Z', 'member')`;
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const identity = Context.get(services, KinIdentity);
    const handlers = (yield* makeKinHandlers(session).pipe(
      Effect.provideService(Kin.KinServer, {
        ...kin,
        services: Option.some(
          Context.add(services, KinIdentity, {
            ...identity,
            resolve: () =>
              Effect.succeed([
                { _tag: "person", orgId: person.orgId, personId: KinPersonId.make("meera") },
              ]),
          }),
        ),
      }),
    )) as unknown as Record<string, (payload: unknown, options: unknown) => Refused>;
    let reads = 0;
    const spy = new Proxy(
      {},
      {
        get: () => void reads++,
        has: () => (reads++, false),
        ownKeys: () => (reads++, []),
        getOwnPropertyDescriptor: () => void reads++,
        getPrototypeOf: () => (reads++, Object.prototype),
      },
    );
    // As the socket hands them over: the payload undecoded.
    const options = { rpc: { payloadSchema: Schema.Unknown } };
    const denied = Object.keys(handlers).filter(
      (tag) => !kinAccessAllows("member", kinRpcAccess(tag) ?? "org_owner"),
    );
    let streams = 0;
    for (const tag of denied) {
      const result = handlers[tag]!(spy, options);
      const exit = Stream.isStream(result)
        ? (streams++, yield* Effect.exit(Stream.runHead(result)))
        : yield* Effect.exit(result);
      assert.isTrue(Exit.isFailure(exit), tag);
      assert.strictEqual(reads, 0, `${tag} read its payload before refusing`);
    }
    assert.isAbove(streams, 0);
    assert.isAbove(denied.length, streams);
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("serves real WS sends, subscriptions and afterSeq resume with org isolation", () =>
  Effect.gen(function* () {
    const { direct, repo, chat, person } = yield* seed;
    const threadId = ThreadId.make("registered-through-runner");
    const runnerConsumer = yield* Effect.gen(function* () {
      const root = yield* Kin.KinServer;
      return Context.get(Option.getOrThrow(root.services), KinIdentity).registerAgentThread;
    });
    const toolConsumer = yield* Effect.gen(function* () {
      const root = yield* Kin.KinServer;
      return Context.get(Option.getOrThrow(root.services), KinIdentity).isAgentThread;
    });
    assert.isFalse(toolConsumer(threadId));
    yield* runnerConsumer({ ...person, agentId: KinAgentId.make("lead"), threadId });
    assert.isTrue(toolConsumer(threadId));
    const handlers = yield* makeKinHandlers(session);
    const serverHandlers = group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) });
    const route = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        const effect = yield* RpcServer.toHttpEffectWebsocket(group);
        yield* router.add("GET", "/ws", effect);
      }),
    ).pipe(
      Layer.provide(serverHandlers),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(RpcAuthorization.layer(AuthStandardClientScopes)),
    );
    const server = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
      ),
    );
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return assert.fail("Expected an internet socket");
    const transport = yield* Layer.build(
      RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
        Layer.provide(NodeSocket.layerWebSocket(`ws://127.0.0.1:${address.port}/ws`)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
    const client = yield* RpcClient.make(group).pipe(Effect.provide(transport));
    assert.deepStrictEqual(yield* client["server.probe"]({}), {});
    const forged = {
      chatId: direct.chatId,
      clientMessageId: "first",
      body: "Hello",
      author: { _tag: "system" },
    };
    const first = yield* client["kin.messages.send"](forged);
    assert.strictEqual(first.clientMessageId, "first");
    assert.include(first.author, { _tag: "human", personId: person.personId });
    const events = yield* Stream.toQueue(
      client["kin.chat.subscribe"]({ chatId: direct.chatId, afterSeq: 0 }),
      { capacity: "unbounded" },
    );
    const backlog = yield* Queue.take(events);
    assert.include(backlog, { _tag: "backlog", lastSeq: 1 });
    if (backlog._tag === "backlog") assert.deepStrictEqual(backlog.messages, [first]);
    const next = yield* client["kin.messages.send"]({
      chatId: direct.chatId,
      clientMessageId: "next",
      body: "Live",
    });
    assert.deepStrictEqual(yield* Queue.take(events), { _tag: "message", message: next });
    const resumed = Option.getOrThrow(
      yield* Stream.runHead(
        client["kin.chat.subscribe"]({ chatId: direct.chatId, afterSeq: first.seq }),
      ),
    );
    assert.include(resumed, { _tag: "backlog", lastSeq: 2 });
    if (resumed._tag === "backlog") assert.deepStrictEqual(resumed.messages, [next]);
    const list = Option.getOrThrow(yield* Stream.runHead(client["kin.chats.subscribe"]({})));
    assert.strictEqual(list._tag, "snapshot");
    if (list._tag === "snapshot") assert.strictEqual(list.chats[0]?.lastSeq, 2);
    const foreignOrg = KinOrgId.make("foreign");
    const foreignChat = KinChatId.make("foreign-chat");
    yield* repo.insertOrg({ orgId: foreignOrg, name: "Other", createdAt: direct.createdAt });
    yield* repo.createChat({
      ...direct,
      orgId: foreignOrg,
      chatId: foreignChat,
      kind: "project_group",
      directKey: null,
    });
    const foreignPerson = {
      _tag: "person" as const,
      orgId: foreignOrg,
      personId: KinPersonId.make("foreign-person"),
    };
    yield* repo.insertPerson({
      ...foreignPerson,
      handle: "foreign",
      displayName: "Other",
      githubLogin: null,
      createdAt: direct.createdAt,
    });
    yield* repo.addMember({
      ...foreignPerson,
      chatId: foreignChat,
      memberId: KinMemberId.make("foreign-member"),
      principal: foreignPerson,
      role: "owner",
      joinedAt: direct.createdAt,
      leftAt: null,
      mutedUntil: null,
    });
    const foreignAgentId = KinAgentId.make("foreign-agent");
    yield* repo.insertAgent({
      ...foreignPerson,
      agentId: foreignAgentId,
      displayName: "Other lead",
      role: "lead",
      ownerPersonId: foreignPerson.personId,
      createdAt: direct.createdAt,
    });
    const foreignMessage = yield* chat.send(foreignPerson, {
      chatId: foreignChat,
      clientMessageId: "foreign-message",
      body: "Private",
    });
    const foreignWidget = {
      ...foreignPerson,
      widgetId: KinWidgetId.make("foreign-widget"),
      messageId: foreignMessage.messageId,
      widgetClass: "native" as const,
      revision: 1,
      source: null,
      feed: null,
      awaiting: [],
      pinnedAt: null,
      closedAt: null,
      updatedAt: direct.createdAt,
      chatId: foreignChat,
      type: "task" as const,
      state: yield* decodeTaskState({
        taskId: "task",
        environmentId: "environment",
        threadId,
        remoteEnvironmentId: null,
        title: "Private",
        model: null,
        status: "working",
        pullRequests: [],
        lastError: null,
        updatedAt: direct.createdAt,
      }),
    };
    yield* repo.insertWidget({ ...foreignWidget, audience: "chat" });
    const orgs = yield* client["kin.orgs.list"]({});
    assert.deepStrictEqual(
      orgs.orgs.map(({ orgId }) => orgId),
      [person.orgId],
    );
    assert.deepStrictEqual(orgs.orgs[0]?.agents, [
      { agentId: KinAgentId.make("lead"), displayName: "Lead", retired: false },
    ]);
    const denials = [
      ["kin.chats.subscribe", Stream.runHead(client["kin.chats.subscribe"]({ orgId: foreignOrg }))],
      [
        "kin.chats.createDirect",
        client["kin.chats.createDirect"]({ orgId: foreignOrg, agentId: KinAgentId.make("lead") }),
      ],
      [
        "kin.chats.createDirect/agent",
        client["kin.chats.createDirect"]({ orgId: person.orgId, agentId: foreignAgentId }),
      ],
      ["kin.chat.subscribe", Stream.runHead(client["kin.chat.subscribe"]({ chatId: foreignChat }))],
      [
        "kin.chat.history",
        client["kin.chat.history"]({ chatId: foreignChat, beforeSeq: 100, limit: 100 }),
      ],
      [
        "kin.messages.send/chat",
        client["kin.messages.send"]({ chatId: foreignChat, body: "No", clientMessageId: "denied" }),
      ],
      [
        "kin.messages.send/message",
        client["kin.messages.send"]({
          chatId: direct.chatId,
          body: "No",
          clientMessageId: "foreign-reply",
          replyTo: foreignMessage.messageId,
        }),
      ],
      ["kin.messages.markRead", client["kin.messages.markRead"]({ chatId: foreignChat, seq: 1 })],
      [
        "kin.widgets.act",
        client["kin.widgets.act"]({
          widgetId: foreignWidget.widgetId,
          revision: 1,
          actionId: "open",
          clientActionId: "denied",
        }),
      ],
    ] as const;
    for (const [method, request] of denials)
      assert.include(
        yield* request.pipe(Effect.flip),
        { reason: "not_found", message: "Avalon Flow record not found." },
        method,
      );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_agents SET retired_at = ${direct.createdAt} WHERE org_id = ${person.orgId} AND agent_id = 'lead'`;
    assert.deepStrictEqual((yield* client["kin.orgs.list"]({})).orgs[0]?.agents, [
      { agentId: KinAgentId.make("lead"), displayName: "Lead", retired: true },
    ]);
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "subscribes before the resume read, deduplicates a concurrent send, then emits live",
  () =>
    Effect.gen(function* () {
      const { chat, repo, person, direct, context } = yield* seed;
      const subscribed = yield* Deferred.make<void>();
      const historyStarted = yield* Deferred.make<void>();
      const releaseHistory = yield* Deferred.make<void>();
      const hub = Context.get(context, Hub.KinChatHub);
      const interceptedRepo = {
        ...repo,
        resume: (input: Parameters<typeof repo.resume>[0]) =>
          Deferred.succeed(historyStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseHistory)),
            Effect.andThen(repo.resume(input)),
          ),
      };
      const service = yield* KinChatService.pipe(
        Effect.provide(
          Layer.fresh(Service.layer).pipe(
            Layer.provide(Layer.succeed(Repository.KinChatRepository, interceptedRepo)),
            Layer.provide(
              Layer.succeed(Hub.KinChatHub, {
                ...hub,
                subscribeForViewer: (viewer) =>
                  hub
                    .subscribeForViewer(viewer)
                    .pipe(Effect.tap(() => Deferred.succeed(subscribed, undefined))),
              }),
            ),
          ),
        ),
      );
      assert.notStrictEqual(service, chat);
      const events = yield* Stream.toQueue(
        service.subscribe(person, { chatId: direct.chatId, afterSeq: 0 }),
        { capacity: "unbounded" },
      );
      yield* Deferred.await(historyStarted);
      assert.isTrue(yield* Deferred.isDone(subscribed));
      const concurrent = yield* chat.send(person, {
        chatId: direct.chatId,
        body: "During read",
        clientMessageId: "concurrent",
      });
      yield* Deferred.succeed(releaseHistory, undefined);
      const backlog = yield* Queue.take(events);
      assert.strictEqual(backlog._tag, "backlog");
      if (backlog._tag === "backlog") assert.deepStrictEqual(backlog.messages, [concurrent]);
      // A person's own send moves their read mark to it.
      assert.include(yield* Queue.take(events), { _tag: "read", seq: concurrent.seq });
      const live = yield* chat.send(person, {
        chatId: direct.chatId,
        body: "After read",
        clientMessageId: "live",
      });
      assert.deepStrictEqual(yield* Queue.take(events), { _tag: "message", message: live });
      assert.include(yield* Queue.take(events), { _tag: "read", seq: live.seq });
      const delayed = yield* repo.insertMessage({
        audience: "chat",
        ...live,
        messageId: KinMessageId.make("delayed"),
        clientMessageId: { kind: "send", id: "delayed" },
      });
      const later = yield* repo.insertMessage({
        audience: "chat",
        ...live,
        messageId: KinMessageId.make("later"),
        clientMessageId: { kind: "send", id: "later" },
      });
      yield* hub.publish({ type: "message.posted", orgId: person.orgId, message: later });
      yield* hub.publish({ type: "message.posted", orgId: person.orgId, message: later });
      yield* hub.publish({ type: "message.posted", orgId: person.orgId, message: delayed });
      assert.deepStrictEqual(yield* Queue.take(events), { _tag: "message", message: later });
      assert.deepStrictEqual(yield* Queue.take(events), { _tag: "message", message: delayed });
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "replaces repeated subscriptions without disturbing a second chat on the same connection",
  () =>
    Effect.gen(function* () {
      const { direct, chat, person, repo } = yield* seed;
      const agentId = KinAgentId.make("second-lead");
      yield* repo.insertAgent({
        ...person,
        agentId,
        ownerPersonId: person.personId,
        displayName: "Finance",
        role: "lead",
        createdAt: "1970-01-01T00:00:00.000Z",
      });
      const second = yield* chat.createDirect(person, { ...person, agentId });
      const handlers = yield* makeKinHandlers(session);
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
            RpcAuthorization.layer(AuthStandardClientScopes),
          ),
        ),
      );
      const subscribe = (chatId: KinChatId) =>
        Stream.toQueue(client["kin.chat.subscribe"]({ chatId }), { capacity: "unbounded" });
      const other = yield* subscribe(second.chatId);
      assert.include(yield* Queue.take(other), { _tag: "backlog" });
      const streams = [];
      for (let open = 0; open < 1_000; open++) {
        const events = yield* subscribe(direct.chatId);
        assert.include(yield* Queue.take(events), { _tag: "backlog" });
        streams.push(events);
      }
      for (const stale of streams.slice(0, -1))
        assert.isTrue(yield* Effect.isFailure(Queue.take(stale)));
      for (const [id, events] of [
        [direct.chatId, streams.at(-1)!],
        [second.chatId, other],
      ] as const) {
        for (const body of ["Invented first", "Invented second"]) {
          const message = yield* client["kin.messages.send"]({
            chatId: id,
            body,
            clientMessageId: body,
          });
          assert.deepStrictEqual(yield* Queue.take(events), { _tag: "message", message });
          assert.include(yield* Queue.take(events), { _tag: "read", seq: message.seq });
        }
      }
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("keeps transport handlers out of persistence", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.readFileString(
      NodeURL.fileURLToPath(new URL("./rpcHandlers.ts", import.meta.url)),
    );
    assert.notMatch(source, /KinChatRepository|sql\/SqlClient|(?:kin|\.\.)\/persistence/);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("resets large backlogs and bounds a resume to the current snapshot", () =>
  Effect.gen(function* () {
    const { chat, person, direct, repo, context, agentId } = yield* seed;
    const presence = yield* Presence.KinPresence;
    const at = "1970-01-01T00:00:00.000Z";
    const line = {
      agentId,
      wakeupId: KinWakeupId.make("tidewater-turn"),
      state: "working",
      label: null,
      startedAt: at,
      since: at,
    } as const;
    yield* presence.set(person.orgId, direct.chatId, line);
    for (let i = 0; i < 201; i++)
      yield* chat.send(person, {
        chatId: direct.chatId,
        body: `Message ${i}`,
        clientMessageId: `message-${i}`,
      });
    assert.deepStrictEqual(
      Option.getOrThrow(
        yield* Stream.runHead(chat.subscribe(person, { chatId: direct.chatId, afterSeq: 0 })),
      ),
      { _tag: "reset", lastSeq: 201, lastChangeSeq: 201, presence: [line] },
    );
    yield* presence.clear(person.orgId, direct.chatId, agentId);
    const resume = Option.getOrThrow(
      yield* Stream.runHead(chat.subscribe(person, { chatId: direct.chatId, afterSeq: 1 })),
    );
    assert.strictEqual(resume._tag, "backlog");
    if (resume._tag === "backlog") {
      assert.strictEqual(resume.messages.length, 200);
      assert.strictEqual(resume.messages[0]?.seq, 2);
      assert.strictEqual(resume.lastSeq, 201);
    }
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE kin_messages SET body = 'Offline edit' WHERE org_id = ${person.orgId} AND chat_id = ${direct.chatId}`;
    assert.deepStrictEqual(
      Option.getOrThrow(
        yield* Stream.runHead(
          chat.subscribe(person, {
            chatId: direct.chatId,
            afterSeq: 201,
            afterChangeSeq: 201,
          }),
        ),
      ),
      { _tag: "reset", lastSeq: 201, lastChangeSeq: 402, presence: [] },
    );
    // A client keeps its change cursor frozen while live, so the stream must refresh it.
    const events = yield* Stream.toQueue(
      chat.subscribe(person, { chatId: direct.chatId, afterSeq: 201, afterChangeSeq: 402 }),
      { capacity: "unbounded" },
    );
    let cursor = yield* Queue.take(events);
    assert.strictEqual(cursor._tag, "backlog");
    const held = new Set<string>();
    let afterSeq = 201;
    // A screen that keeps up: each message read as it arrives, with every hundredth's checkpoint.
    for (let i = 0; i < 201; i++) {
      const sent = yield* chat.send(person, {
        chatId: direct.chatId,
        body: `Live ${i}`,
        clientMessageId: `live-${i}`,
      });
      while (!held.has(sent.messageId)) {
        const event = yield* Queue.take(events);
        if (event._tag === "message") {
          held.add(event.message.messageId);
          afterSeq = Math.max(afterSeq, event.message.seq);
        } else if (event._tag === "backlog") {
          assert.isFalse(event.messages.some((m) => held.has(m.messageId)));
          cursor = event;
        }
      }
    }
    assert.strictEqual(cursor._tag, "backlog");
    if (cursor._tag !== "backlog") return;
    const reconnect = Option.getOrThrow(
      yield* Stream.runHead(
        chat.subscribe(person, {
          chatId: direct.chatId,
          afterSeq,
          afterChangeSeq: cursor.lastChangeSeq,
        }),
      ),
    );
    assert.strictEqual(reconnect._tag, "backlog");

    // Widget writes bump their anchor's change_seq too, so widget-only activity must refresh it.
    const hub = Context.get(context, Hub.KinChatHub);
    const anchors = yield* sql<{
      messageId: string;
      seq: number;
    }>`SELECT message_id AS "messageId", seq
      FROM kin_messages WHERE org_id = ${person.orgId} AND chat_id = ${direct.chatId} ORDER BY seq LIMIT 201`;
    const widgets = [];
    for (const [i, anchor] of anchors.entries()) {
      const widget = {
        orgId: person.orgId,
        chatId: direct.chatId,
        widgetId: KinWidgetId.make(`live-widget-${i}`),
        messageId: KinMessageId.make(anchor.messageId),
        widgetClass: "native" as const,
        revision: 1,
        source: null,
        feed: null,
        awaiting: [],
        pinnedAt: null,
        closedAt: null,
        updatedAt: direct.createdAt,
        type: "task" as const,
        state: yield* decodeTaskState({
          taskId: `task-${i}`,
          environmentId: "environment",
          threadId: ThreadId.make(`thread-${i}`),
          remoteEnvironmentId: null,
          title: "Task",
          model: null,
          status: "working",
          pullRequests: [],
          lastError: null,
          updatedAt: direct.createdAt,
        }),
      };
      yield* repo.insertWidget({ ...widget, audience: "chat" });
      widgets.push(widget);
    }
    const [frozen] = yield* sql<{ seq: number; change: number }>`SELECT MAX(seq) AS seq,
      MAX(change_seq) AS change FROM kin_messages WHERE org_id = ${person.orgId} AND chat_id = ${direct.chatId}`;
    const widgetEvents = yield* Stream.toQueue(
      chat.subscribe(person, {
        chatId: direct.chatId,
        afterSeq: frozen!.seq,
        afterChangeSeq: frozen!.change,
      }),
      { capacity: "unbounded" },
    );
    let widgetCursor = yield* Queue.take(widgetEvents);
    assert.strictEqual(widgetCursor._tag, "backlog");
    for (const widget of widgets) {
      yield* sql`UPDATE kin_widgets SET revision = 2 WHERE org_id = ${person.orgId} AND widget_id = ${widget.widgetId}`;
      yield* hub.publish({
        type: "widget.updated",
        orgId: person.orgId,
        widget: { ...widget, revision: 2 },
      });
    }
    // Updates the checkpoint already carried arrive in its backlog, not again live.
    const seen = new Set<string>();
    while (seen.size < widgets.length) {
      const event = yield* Queue.take(widgetEvents);
      if (event._tag === "widget") seen.add(event.widget.widgetId);
      else if (event._tag === "backlog") {
        widgetCursor = event;
        for (const widget of event.widgets) seen.add(widget.widgetId);
      }
    }
    assert.strictEqual(widgetCursor._tag, "backlog");
    if (widgetCursor._tag !== "backlog") return;
    const widgetReconnect = Option.getOrThrow(
      yield* Stream.runHead(
        chat.subscribe(person, {
          chatId: direct.chatId,
          afterSeq: frozen!.seq,
          afterChangeSeq: widgetCursor.lastChangeSeq,
        }),
      ),
    );
    assert.strictEqual(widgetReconnect._tag, "backlog");
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("subscribes before the list snapshot and drops buffered state already in it", () =>
  Effect.gen(function* () {
    const { chat, person, direct, context } = yield* seed;
    const hub = Context.get(context, Hub.KinChatHub);
    const service = yield* KinChatService.pipe(
      Effect.provide(
        Layer.fresh(Service.layer).pipe(
          Layer.provide(
            Layer.succeed(
              Repository.KinChatRepository,
              Context.get(context, Repository.KinChatRepository),
            ),
          ),
          Layer.provide(
            Layer.succeed(Hub.KinChatHub, {
              ...hub,
              subscribeForViewer: (viewer) =>
                hub.subscribeForViewer(viewer).pipe(
                  Effect.tap(() =>
                    chat
                      .send(person, {
                        chatId: direct.chatId,
                        clientMessageId: "during-list",
                        body: "During snapshot",
                      })
                      .pipe(Effect.orDie),
                  ),
                ),
            }),
          ),
        ),
      ),
    );
    const queue = yield* Stream.toQueue(service.subscribeChats([person], {}), {
      capacity: "unbounded",
    });
    const initial = yield* Queue.take(queue);
    assert.strictEqual(initial._tag, "snapshot");
    if (initial._tag === "snapshot") assert.strictEqual(initial.chats[0]?.lastSeq, 1);
    yield* chat.send(person, {
      chatId: direct.chatId,
      clientMessageId: "after-list",
      body: "After snapshot",
    });
    const live = yield* Queue.take(queue);
    assert.strictEqual(live._tag, "chat");
    if (live._tag === "chat") assert.strictEqual(live.chat.lastSeq, 2);
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("denies settings-only sessions before Kin handlers execute", () =>
  Effect.gen(function* () {
    const handlers = yield* makeKinHandlers({ ...session, scopes: [AuthSettingsWriteScope] });
    const client = yield* RpcTest.makeClient(group).pipe(
      Effect.provide(
        Layer.merge(
          group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
          RpcAuthorization.layer([AuthSettingsWriteScope]),
        ),
      ),
    );
    assert.strictEqual(
      (yield* client["kin.orgs.list"]({}).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );
  }).pipe(Effect.provide(Layer.merge(Sqlite.layerMemory, kinHostDependencies))),
);

it.effect("drops a failed waiting read without ending the chat list stream", () =>
  Effect.gen(function* () {
    const { repo, person, direct, context, chat } = yield* seed;
    const hub = Context.get(context, Hub.KinChatHub);
    const service = yield* KinChatService.pipe(
      Effect.provide(
        Layer.fresh(Service.layer).pipe(
          Layer.provide(
            Layer.succeed(Repository.KinChatRepository, {
              ...repo,
              getWaiting: () =>
                Effect.fail(
                  new KinChatError({
                    reason: "not_found",
                    message: "Avalon Flow record not found.",
                  }),
                ),
            }),
          ),
        ),
      ),
    );
    const events = yield* Stream.toQueue(service.subscribeChats([person], {}), {
      capacity: "unbounded",
    });
    assert.strictEqual((yield* Queue.take(events))._tag, "snapshot");
    yield* hub.publish({
      type: "waiting.updated",
      orgId: person.orgId,
      item: {
        ...person,
        chatId: direct.chatId,
        waitingId: KinWaitingId.make("failed-read"),
        messageId: null,
        widgetId: null,
        reason: "mention",
        createdAt: direct.createdAt,
        resolvedAt: null,
        resolution: null,
      },
    });
    yield* chat.send(person, {
      chatId: direct.chatId,
      body: "Still live",
      clientMessageId: "marker",
    });
    const next = yield* Queue.take(events);
    assert.strictEqual(next._tag, "chat");
    if (next._tag === "chat") assert.strictEqual(next.chat.lastSeq, 1);
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "serves budget and time zone settings to the owner and refuses non-owner and foreign organizations",
  () =>
    Effect.gen(function* () {
      const { person, repo } = yield* seed;
      const handlers = yield* makeKinHandlers(session);
      const client = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
            RpcAuthorization.layer(AuthStandardClientScopes),
          ),
        ),
      );
      const input = { orgId: person.orgId, limits: { leadUnits: 300, workerUnits: 600 } };
      // Teammates' own limit stays unset when the owner sets only the org's.
      const stored = { ...input.limits, teammateUnits: null };
      assert.deepStrictEqual((yield* client["kin.budget.set"](input)).limits, stored);
      assert.deepStrictEqual(
        (yield* client["kin.budget.get"]({ orgId: person.orgId })).limits,
        stored,
      );
      assert.include(
        yield* client["kin.budget.set"]({ ...input, orgId: KinOrgId.make("foreign") }).pipe(
          Effect.flip,
        ),
        { reason: "not_found" },
      );
      const memberId = KinPersonId.make("non-owner");
      yield* repo.insertPerson({
        orgId: person.orgId,
        personId: memberId,
        handle: "member",
        displayName: "Member",
        githubLogin: null,
        createdAt: "1970-01-01T00:00:00.000Z",
      });
      const kin = yield* Kin.KinServer;
      const services = Option.getOrThrow(kin.services);
      const identity = Context.get(services, KinIdentity);
      const memberHandlers = yield* makeKinHandlers(session).pipe(
        Effect.provideService(Kin.KinServer, {
          ...kin,
          services: Option.some(
            Context.add(services, KinIdentity, {
              ...identity,
              resolve: () =>
                Effect.succeed([{ _tag: "person", orgId: person.orgId, personId: memberId }]),
            }),
          ),
        }),
      );
      const memberClient = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({ ...memberHandlers, "server.probe": () => Effect.succeed({}) }),
            RpcAuthorization.layer(AuthStandardClientScopes),
          ),
        ),
      );
      // A member is refused before any handler runs (`KIN_RPC_ACCESS`).
      assert.include(yield* memberClient["kin.budget.set"](input).pipe(Effect.flip), {
        _tag: "EnvironmentAuthorizationError",
      });
      const readOnly = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
            RpcAuthorization.layer([AuthOrchestrationReadScope]),
          ),
        ),
      );
      const zone = { orgId: person.orgId, timeZone: "Asia/Kolkata" };
      assert.deepStrictEqual(yield* client["kin.triggers.getTimeZone"]({ orgId: person.orgId }), {
        ...zone,
        // None set: the host's zone stands in, and the answer says so.
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        fromHost: true,
      });
      assert.include(yield* memberClient["kin.triggers.setTimeZone"](zone).pipe(Effect.flip), {
        _tag: "EnvironmentAuthorizationError",
      });
      assert.strictEqual(
        (yield* readOnly["kin.budget.set"](input).pipe(Effect.flip))._tag,
        "EnvironmentAuthorizationError",
      );
      assert.strictEqual(
        (yield* readOnly["kin.triggers.setTimeZone"](zone).pipe(Effect.flip))._tag,
        "EnvironmentAuthorizationError",
      );
      // Where visuals may load from is the owner's alone: a teammate's session and a session
      // without the settings grant are both refused, whatever they ask.
      const host = { orgId: person.orgId, host: "tiles.example.com" };
      assert.deepStrictEqual(yield* client["kin.visuals.hosts.allow"](host), {
        orgId: person.orgId,
        hosts: ["tiles.example.com"],
      });
      for (const call of [
        memberClient["kin.visuals.hosts.list"]({ orgId: person.orgId }),
        memberClient["kin.visuals.hosts.allow"]({ ...host, host: "evil.example.com" }),
        memberClient["kin.visuals.hosts.remove"](host),
      ])
        assert.strictEqual((yield* call.pipe(Effect.flip))._tag, "EnvironmentAuthorizationError");
      for (const call of [
        readOnly["kin.visuals.hosts.list"]({ orgId: person.orgId }),
        readOnly["kin.visuals.hosts.allow"](host),
        readOnly["kin.visuals.hosts.remove"](host),
      ])
        assert.strictEqual((yield* call.pipe(Effect.flip))._tag, "EnvironmentAuthorizationError");
      assert.deepStrictEqual(yield* client["kin.visuals.hosts.remove"](host), {
        orgId: person.orgId,
        hosts: [],
      });
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("lets only the owner stop and resume Kin over RPC; members may read the state", () =>
  Effect.gen(function* () {
    const { person, repo } = yield* seed;
    const clientFor = (
      handlers: Effect.Success<ReturnType<typeof makeKinHandlers>>,
      scopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes,
    ) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );
    const handlers = yield* makeKinHandlers(session);
    const client = yield* clientFor(handlers);
    const input = { orgId: person.orgId };
    const paused = yield* client["kin.org.pause"]({ ...input, reason: "Going offline" });
    assert.include(paused, { paused: true, pausedBy: person.personId, reason: "Going offline" });
    assert.deepStrictEqual(yield* client["kin.org.pause"](input), paused);
    assert.deepStrictEqual(yield* client["kin.org.get"](input), paused);
    assert.include(
      yield* client["kin.org.pause"]({ orgId: KinOrgId.make("foreign") }).pipe(Effect.flip),
      { reason: "not_found" },
    );

    const memberId = KinPersonId.make("stop-member");
    yield* repo.insertPerson({
      orgId: person.orgId,
      personId: memberId,
      handle: "stop-member",
      displayName: "Member",
      githubLogin: null,
      createdAt: "1970-01-01T00:00:00.000Z",
    });
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const identity = Context.get(services, KinIdentity);
    const memberHandlers = yield* makeKinHandlers(session).pipe(
      Effect.provideService(Kin.KinServer, {
        ...kin,
        services: Option.some(
          Context.add(services, KinIdentity, {
            ...identity,
            resolve: () =>
              Effect.succeed([{ _tag: "person", orgId: person.orgId, personId: memberId }]),
          }),
        ),
      }),
    );
    const member = yield* clientFor(memberHandlers);
    // The owner's own words for why stay his.
    assert.deepStrictEqual(yield* member["kin.org.get"](input), { ...paused, reason: null });
    // QA Q15: a teammate's session holds only kin:chat, and still sees the switch and the zone.
    const teammate = yield* clientFor(memberHandlers, [AuthKinChatScope]);
    assert.deepStrictEqual(yield* teammate["kin.org.get"](input), { ...paused, reason: null });
    assert.deepStrictEqual(yield* teammate["kin.triggers.getTimeZone"](input), {
      ...input,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      fromHost: true,
    });
    // The budget's amounts stay with the owner's settings.
    assert.strictEqual(
      (yield* teammate["kin.budget.get"](input).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );
    assert.include(yield* member["kin.org.resume"](input).pipe(Effect.flip), {
      _tag: "EnvironmentAuthorizationError",
    });
    assert.include(yield* member["kin.org.pause"](input).pipe(Effect.flip), {
      _tag: "EnvironmentAuthorizationError",
    });
    const readOnly = yield* clientFor(handlers, [AuthOrchestrationReadScope]);
    // Reading the switch is Kin's chat scope now: a session without it sees no Kin at all.
    for (const method of ["kin.org.pause", "kin.org.resume", "kin.org.get"] as const)
      assert.strictEqual(
        (yield* readOnly[method](input).pipe(Effect.flip))._tag,
        "EnvironmentAuthorizationError",
      );

    const resumed = yield* client["kin.org.resume"](input);
    assert.isFalse(resumed.paused);
    assert.deepStrictEqual(yield* client["kin.org.resume"](input), resumed);
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("creates many leads over RPC for the owner only, through the CLI's create", () =>
  Effect.gen(function* () {
    const { person, repo } = yield* seed;
    const clientFor = (
      handlers: Effect.Success<ReturnType<typeof makeKinHandlers>>,
      scopes: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes,
    ) =>
      RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
            RpcAuthorization.layer(scopes),
          ),
        ),
      );
    const settings = ServerSettings.layerTest();
    const handlers = yield* makeKinHandlers(session).pipe(Effect.provide(settings));
    const client = yield* clientFor(handlers);
    const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" };
    const input = {
      orgId: person.orgId,
      name: "Growth",
      domain: "growth",
      charter: "Grow signups.",
      model: claude,
    };
    const growth = yield* client["kin.lead.create"](input);
    assert.include(growth, {
      outcome: "created",
      domain: "growth",
      level: "L0",
      createdByPersonId: person.personId,
    });
    // The third lead copies the first lead's model.
    const { model: _model, ...noModel } = input;
    const social = yield* client["kin.lead.create"]({
      ...noModel,
      name: "Social",
      domain: "social-media",
    });
    assert.strictEqual(social.outcome, "created");
    assert.notStrictEqual(social.ownerChatId, growth.ownerChatId);
    assert.deepStrictEqual(yield* client["kin.lead.create"](input), {
      ...growth,
      outcome: "existing",
    });
    assert.include(
      yield* client["kin.lead.create"]({ ...input, orgId: KinOrgId.make("foreign") }).pipe(
        Effect.flip,
      ),
      { reason: "not_allowed" },
    );

    // A member's session is refused by the service, and a session without the settings grant
    // never reaches it.
    const memberId = KinPersonId.make("lead-member");
    yield* repo.insertPerson({
      orgId: person.orgId,
      personId: memberId,
      handle: "lead-member",
      displayName: "Member",
      githubLogin: null,
      createdAt: "1970-01-01T00:00:00.000Z",
    });
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const identity = Context.get(services, KinIdentity);
    const member = yield* clientFor(
      yield* makeKinHandlers(session).pipe(
        Effect.provide(settings),
        Effect.provideService(Kin.KinServer, {
          ...kin,
          services: Option.some(
            Context.add(services, KinIdentity, {
              ...identity,
              resolve: () =>
                Effect.succeed([{ _tag: "person", orgId: person.orgId, personId: memberId }]),
            }),
          ),
        }),
      ),
    );
    assert.include(
      yield* member["kin.lead.create"]({ ...input, domain: "finance" }).pipe(Effect.flip),
      { _tag: "EnvironmentAuthorizationError" },
    );
    const operator = yield* clientFor(handlers, [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
    ]);
    assert.strictEqual(
      (yield* operator["kin.lead.create"]({ ...input, domain: "finance" }).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );

    // The owner lists their leads and edits one; a member sees none and edits none.
    const org = { orgId: person.orgId };
    const listed = (yield* client["kin.leads.list"](org)).leads;
    // Both were created in the same instant, so their order is the ids'.
    assert.sameDeepMembers(
      listed.map(({ agentId, name, ownerChatId }) => ({ agentId, name, ownerChatId })),
      [growth, social].map(({ agentId, name, ownerChatId }) => ({ agentId, name, ownerChatId })),
    );
    // Leads are part of the chat list, so a session that can't chat can't list them.
    assert.strictEqual(
      (yield* operator["kin.leads.list"](org).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );
    // A teammate gets none of the owner's leads, only the agents she may start a chat with.
    const { messageable, ...rest } = yield* member["kin.leads.list"](org);
    assert.deepStrictEqual(rest, {
      leads: [],
      contacts: [],
      teamAgentId: null,
      companyChat: null,
    });
    assert.sameDeepMembers(
      [...(messageable ?? [])],
      [growth, social].map(({ orgId, agentId, name }) => ({
        orgId,
        agentId,
        name,
        intro: "",
        ownerName: "Owner",
      })),
    );
    assert.deepStrictEqual(yield* client["kin.leads.list"]({ orgId: KinOrgId.make("foreign") }), {
      leads: [],
      contacts: [],
      messageable: [],
      teamAgentId: null,
      companyChat: null,
    });
    const edit = { ...org, agentId: growth.agentId, charter: "Grow paid signups." };
    assert.deepStrictEqual(yield* client["kin.lead.update"](edit), {
      ...listed.find((lead) => lead.agentId === growth.agentId)!,
      charter: "Grow paid signups.",
    });
    assert.include(yield* member["kin.lead.update"](edit).pipe(Effect.flip), {
      _tag: "EnvironmentAuthorizationError",
    });
    assert.strictEqual(
      (yield* operator["kin.lead.update"](edit).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );
    assert.include(
      yield* client["kin.lead.update"]({ ...edit, orgId: KinOrgId.make("foreign") }).pipe(
        Effect.flip,
      ),
      { reason: "not_found" },
    );
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(
      yield* sql`SELECT domain FROM kin_leads WHERE org_id = ${person.orgId} ORDER BY domain`,
      [{ domain: "growth" }, { domain: "social-media" }],
    );

    // Retiring and restoring are owner-level: neither a member nor a session that can't chat
    // reaches the service. The owner's chat-only session (his phone) is still the owner.
    const target = { ...org, agentId: social.agentId };
    assert.strictEqual(
      (yield* member["kin.lead.retire"](target).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );
    for (const method of ["kin.lead.retire", "kin.lead.restore"] as const)
      assert.strictEqual(
        (yield* operator[method](target).pipe(Effect.flip))._tag,
        "EnvironmentAuthorizationError",
      );
    const retired = yield* client["kin.lead.retire"](target);
    assert.strictEqual(retired.retired?.byPersonId, person.personId);
    assert.deepStrictEqual(
      (yield* client["kin.leads.list"](org)).leads.map((lead) => lead.agentId),
      [growth.agentId],
    );
    assert.deepStrictEqual(
      (yield* client["kin.leads.list"]({ ...org, includeRetired: true })).leads.map((lead) => [
        lead.agentId,
        lead.retired !== undefined,
      ]),
      [
        [growth.agentId, false],
        [social.agentId, true],
      ],
    );
    // The owner's last agent stays.
    assert.include(
      yield* client["kin.lead.retire"]({ ...org, agentId: growth.agentId }).pipe(Effect.flip),
      { reason: "invalid_state" },
    );
    assert.strictEqual(
      (yield* member["kin.lead.restore"](target).pipe(Effect.flip))._tag,
      "EnvironmentAuthorizationError",
    );
    assert.isUndefined((yield* client["kin.lead.restore"](target)).retired);
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect(
  "a teammate's chat-only session messages any lead not restricted for them, in a chat outside the owner's list",
  () =>
    Effect.gen(function* () {
      const { person, repo, direct } = yield* seed;
      const settings = ServerSettings.layerTest();
      const kin = yield* Kin.KinServer;
      const services = Option.getOrThrow(kin.services);
      const identity = Context.get(services, KinIdentity);
      const clientFor = (
        scopes: ReadonlyArray<AuthEnvironmentScope>,
        as?: { readonly personId: KinPersonId },
      ) =>
        makeKinHandlers(session).pipe(
          Effect.provide(settings),
          Effect.provideService(Kin.KinServer, {
            ...kin,
            services: Option.some(
              as === undefined
                ? services
                : Context.add(services, KinIdentity, {
                    ...identity,
                    resolve: () => Effect.succeed([{ _tag: "person", orgId: person.orgId, ...as }]),
                  }),
            ),
          }),
          Effect.flatMap((handlers) =>
            RpcTest.makeClient(group).pipe(
              Effect.provide(
                Layer.merge(
                  group.toLayer({ ...handlers, "server.probe": () => Effect.succeed({}) }),
                  RpcAuthorization.layer(scopes),
                ),
              ),
            ),
          ),
        );
      const owner = yield* clientFor(AuthStandardClientScopes);
      const people = [KinPersonId.make("priya"), KinPersonId.make("sam")] as const;
      for (const personId of people)
        yield* repo.insertPerson({
          orgId: person.orgId,
          personId,
          handle: personId,
          displayName: personId === "priya" ? "Priya" : "Sam",
          githubLogin: null,
          createdAt: "1970-01-01T00:00:00.000Z",
        });
      const [priyaId, samId] = people;
      const priya = yield* clientFor([AuthKinChatScope], { personId: priyaId });
      const sam = yield* clientFor([AuthKinChatScope], { personId: samId });
      const claude = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      };
      const make = (name: string, domain: string) =>
        owner["kin.lead.create"]({
          orgId: person.orgId,
          name,
          domain,
          charter: `Private to the owner: ${name}.`,
          intro: `${name} questions.`,
          model: claude,
        });
      const finance = yield* make("Finance", "finance");
      const growth = yield* make("Growth", "growth");
      const org = { orgId: person.orgId };
      const lead = { ...org, agentId: finance.agentId };
      const send = (
        client: typeof priya,
        chatId: KinChatId,
        clientMessageId: string,
        body = "Is the invoice out?",
      ) => client["kin.messages.send"]({ chatId, clientMessageId, body });
      const page = (client: typeof priya, chatId: KinChatId) =>
        client["kin.chat.history"]({ chatId, beforeSeq: 1000, limit: 50 });

      // Who may message a lead is the owner's to read and change: a teammate's session never
      // reaches the service, whichever lead or person it names.
      const refused = <A>(attempt: Effect.Effect<A, { readonly _tag: string }>) =>
        attempt.pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        );
      const unauthorized = "EnvironmentAuthorizationError";
      assert.strictEqual(yield* refused(priya["kin.lead.access.list"](lead)), unauthorized);
      assert.strictEqual(
        yield* refused(priya["kin.lead.access.grant"]({ ...lead, personId: priyaId })),
        unauthorized,
      );
      assert.strictEqual(
        yield* refused(priya["kin.lead.access.revoke"]({ ...lead, personId: samId })),
        unauthorized,
      );
      assert.strictEqual(
        yield* refused(priya["kin.lead.update"]({ ...lead, intro: "Mine now." })),
        unauthorized,
      );
      // Anyone in the company may message any agent: no grant is needed to start.
      yield* owner["kin.lead.update"]({ ...lead, intro: "Handles invoices." });
      const chat = yield* priya["kin.chats.createDirect"](lead);
      // All she is told about it: no charter, domain, model or work, and none of the owner's leads.
      // She is told whose workspace it is, since that person can see the chat.
      const financeContact = {
        ...lead,
        name: "Finance",
        intro: "Handles invoices.",
        chatId: chat.chatId,
        ownerName: "Owner",
      };
      const contacts = Effect.map(priya["kin.leads.list"](org), (list) => ({
        ...list,
        contacts: list.contacts?.filter((one) => one.agentId === finance.agentId),
        messageable: list.messageable?.filter((one) => one.agentId === finance.agentId),
      }));
      const { chatId: _chatId, ...startable } = financeContact;
      assert.deepStrictEqual(yield* contacts, {
        leads: [],
        contacts: [financeContact],
        messageable: [startable],
        teamAgentId: null,
        companyChat: null,
      });
      assert.strictEqual((yield* priya["kin.chats.createDirect"](lead)).chatId, chat.chatId);
      yield* send(priya, chat.chatId, "hers-1");
      assert.lengthOf((yield* page(priya, chat.chatId)).messages, 1);
      yield* priya["kin.chats.createDirect"]({ ...org, agentId: growth.agentId });

      // Her own chat: not the owner's chats with either lead, or someone else's chat.
      for (const chatId of [finance.ownerChatId, growth.ownerChatId, direct.chatId]) {
        assert.include(yield* page(priya, chatId).pipe(Effect.flip), { reason: "not_found" });
        assert.include(yield* send(priya, chatId, `into-${chatId}`).pipe(Effect.flip), {
          reason: "not_found",
        });
        assert.include(
          yield* priya["kin.chat.subscribe"]({ chatId }).pipe(Stream.runHead, Effect.flip),
          { reason: "not_found" },
        );
      }
      // Sam has a chat of his own with it, and Priya's chat is not his.
      assert.notStrictEqual((yield* sam["kin.chats.createDirect"](lead)).chatId, chat.chatId);
      assert.include(yield* page(sam, chat.chatId).pipe(Effect.flip), { reason: "not_found" });
      // Nor is it in the owner's Kin chats, though the owner can still see it on the machine.
      assert.include(yield* page(owner, chat.chatId).pipe(Effect.flip), { reason: "not_found" });
      assert.include(yield* send(owner, chat.chatId, "owner-in").pipe(Effect.flip), {
        reason: "not_found",
      });
      const listed = Effect.map(owner["kin.lead.access.list"](lead), (result) =>
        result.people.map((one) => one.personId),
      );
      assert.includeMembers(yield* listed, [priyaId, samId]);

      // Restricted: she reads what was said and can add nothing, and can't start over.
      const revoked = yield* owner["kin.lead.access.revoke"]({ ...lead, personId: priyaId });
      assert.notInclude(
        revoked.people.map((one) => one.personId),
        priyaId,
      );
      assert.include(
        revoked.people.map((one) => one.personId),
        samId,
      );
      assert.include(yield* send(priya, chat.chatId, "hers-2").pipe(Effect.flip), {
        reason: "not_allowed",
      });
      assert.include(yield* priya["kin.chats.createDirect"](lead).pipe(Effect.flip), {
        reason: "not_allowed",
      });
      assert.lengthOf((yield* page(priya, chat.chatId)).messages, 1);
      assert.deepStrictEqual((yield* contacts).contacts, []);
      assert.deepStrictEqual((yield* contacts).messageable, []);
      // Lifted: the same chat.
      yield* owner["kin.lead.access.grant"]({ ...lead, personId: priyaId });
      yield* send(priya, chat.chatId, "hers-3");
      assert.strictEqual((yield* contacts).contacts?.[0]?.chatId, chat.chatId);

      // Settings' list of restricted pairs: two people too, whose own chat turns read-only, and
      // the groups both stay in.
      const theirs = yield* priya["kin.chats.withPerson"]({ ...org, personId: samId });
      yield* owner["kin.groups.create"]({
        ...org,
        title: "Shoot crew",
        agentIds: [],
        personIds: [samId, priyaId],
      });
      const pair = {
        ...org,
        a: { kind: "person" as const, personId: samId },
        b: { kind: "person" as const, personId: priyaId },
      };
      assert.deepStrictEqual(
        (yield* owner["kin.reach.set"]({ ...pair, restricted: true })).limits.map((limit) => [
          limit.one,
          limit.other,
          limit.groups,
        ]),
        [[pair.b, pair.a, ["Shoot crew"]]],
      );
      assert.strictEqual(
        yield* refused(priya["kin.reach.set"]({ ...pair, restricted: false })),
        unauthorized,
      );
      assert.include(yield* send(priya, theirs.chatId, "to-sam").pipe(Effect.flip), {
        reason: "not_allowed",
      });
      // Whatever its member rows say, a write between the pair is refused.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_chat_members SET role = 'member' WHERE chat_id = ${theirs.chatId}`;
      assert.include(yield* send(priya, theirs.chatId, "to-sam-by-rows").pipe(Effect.flip), {
        reason: "not_allowed",
      });
      assert.include(
        yield* sam["kin.chats.withPerson"]({ ...org, personId: priyaId }).pipe(Effect.flip),
        { reason: "not_allowed" },
      );
      assert.deepStrictEqual(
        (yield* owner["kin.reach.set"]({ ...pair, restricted: false })).limits,
        [],
      );
      yield* send(priya, theirs.chatId, "to-sam-again");
      assert.deepStrictEqual((yield* owner["kin.reach.list"](org)).limits, []);
      // The owner is never restricted.
      yield* owner["kin.reach.set"]({
        ...pair,
        a: { kind: "person", personId: person.personId },
        restricted: true,
      }).pipe(Effect.flip);
      assert.deepStrictEqual((yield* owner["kin.reach.list"](org)).limits, []);
      // Lifting one for someone since removed lifts the row and opens no chat.
      const samFinance = {
        ...org,
        a: { kind: "person" as const, personId: samId },
        b: { kind: "agent" as const, agentId: finance.agentId },
      };
      yield* owner["kin.reach.set"]({ ...samFinance, restricted: true });
      yield* sql`UPDATE kin_people SET removed_at = 1 WHERE person_id = ${samId}`;
      yield* owner["kin.reach.set"]({ ...samFinance, restricted: false });
      assert.deepStrictEqual(
        yield* sql`SELECT 1 AS live FROM kin_reach_limits WHERE other_id = ${samId}
          AND lifted_at IS NULL`,
        [],
      );
    }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("replays offline edits, deletions and widget revisions once with afterChangeSeq", () =>
  Effect.gen(function* () {
    const { chat, repo, person, direct } = yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const old = yield* chat.send(person, {
      chatId: direct.chatId,
      body: "Old",
      clientMessageId: "old",
    });
    const removed = yield* chat.send(person, {
      chatId: direct.chatId,
      body: "Remove",
      clientMessageId: "remove",
    });
    const latest = yield* chat.send(person, {
      chatId: direct.chatId,
      body: "Latest",
      clientMessageId: "latest",
    });
    const widgetId = KinWidgetId.make("offline-widget");
    yield* repo.insertWidget({
      audience: "chat",
      ...person,
      chatId: direct.chatId,
      messageId: old.messageId,
      widgetId,
      widgetClass: "native",
      type: "task",
      state: {},
      source: null,
      feed: null,
      awaiting: [],
      pinnedAt: null,
      closedAt: null,
      updatedAt: direct.createdAt,
    });
    const baseline = Option.getOrThrow(
      yield* Stream.runHead(
        chat.subscribe(person, { chatId: direct.chatId, afterSeq: latest.seq }),
      ),
    );
    assert.strictEqual(baseline._tag, "backlog");
    if (baseline._tag !== "backlog") return;
    yield* sql`UPDATE kin_messages SET body = 'Edited', edited_at = '1970-01-01T00:00:01.000Z' WHERE org_id = ${person.orgId} AND message_id = ${old.messageId}`;
    yield* sql`UPDATE kin_messages SET body = '', status = 'deleted' WHERE org_id = ${person.orgId} AND message_id = ${removed.messageId}`;
    yield* sql`UPDATE kin_widgets SET revision = 2 WHERE org_id = ${person.orgId} AND widget_id = ${widgetId}`;
    const event = Option.getOrThrow(
      yield* Stream.runHead(
        chat.subscribe(person, {
          chatId: direct.chatId,
          afterSeq: latest.seq,
          afterChangeSeq: baseline.lastChangeSeq,
        }),
      ),
    );
    const legacy = Option.getOrThrow(
      yield* Stream.runHead(
        chat.subscribe(person, { chatId: direct.chatId, afterSeq: latest.seq }),
      ),
    );
    assert.include(legacy, { _tag: "backlog" });
    if (legacy._tag === "backlog")
      assert.deepStrictEqual([legacy.messages, legacy.widgets], [[], []]);
    assert.strictEqual(event._tag, "backlog");
    if (event._tag !== "backlog") return;
    assert.deepStrictEqual(
      event.messages.map((m) => [m.messageId, m.body, m.status]),
      [
        [old.messageId, "Edited", "posted"],
        [removed.messageId, "", "deleted"],
      ],
    );
    assert.deepStrictEqual(
      event.widgets.map((w) => [w.widgetId, w.revision]),
      [[widgetId, 2]],
    );
    assert.strictEqual(new Set(event.messages.map((m) => m.messageId)).size, event.messages.length);
    assert.isDefined(event.lastChangeSeq);
    const cursor = {
      chatId: direct.chatId,
      afterSeq: event.lastSeq,
      afterChangeSeq: event.lastChangeSeq,
    };
    const unchanged = Option.getOrThrow(yield* Stream.runHead(chat.subscribe(person, cursor)));
    assert.include(unchanged, { _tag: "backlog" });
    if (unchanged._tag === "backlog")
      assert.deepStrictEqual([unchanged.messages, unchanged.widgets], [[], []]);
    yield* sql`UPDATE kin_widgets SET revision = 3 WHERE org_id = ${person.orgId} AND widget_id = ${widgetId}`;
    const changed = Option.getOrThrow(yield* Stream.runHead(chat.subscribe(person, cursor)));
    assert.strictEqual(changed._tag, "backlog");
    if (changed._tag === "backlog") {
      assert.deepStrictEqual(
        changed.messages.map((m) => m.messageId),
        [old.messageId],
      );
      assert.deepStrictEqual(
        changed.widgets.map((w) => w.revision),
        [3],
      );
    }
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("maps a real persistence failure to retryable unavailable and preserves refusals", () =>
  Effect.gen(function* () {
    const { direct } = yield* seed;
    const handlers = yield* makeKinHandlers(session);
    assert.include(
      yield* handlers["kin.chat.history"]({
        chatId: KinChatId.make("missing"),
        beforeSeq: 100,
        limit: 10,
      }).pipe(Effect.flip),
      { reason: "not_found" },
    );
    const kin = yield* Kin.KinServer;
    const services = Option.getOrThrow(kin.services);
    const identity = Context.get(services, KinIdentity);
    const broken = yield* makeKinHandlers(session).pipe(
      Effect.provideService(Kin.KinServer, {
        ...kin,
        services: Option.some(
          Context.add(services, KinIdentity, {
            ...identity,
            resolve: () => Effect.die("identity defect"),
          }),
        ),
      }),
    );
    assert.include(yield* broken["kin.orgs.list"]().pipe(Effect.flip), { reason: "unavailable" });
    assert.include(
      yield* Stream.runHead(broken["kin.chat.subscribe"]({ chatId: direct.chatId })).pipe(
        Effect.flip,
      ),
      { reason: "unavailable" },
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE kin_widgets`;
    yield* sql`DROP TABLE kin_messages`;
    assert.include(
      yield* handlers["kin.chat.history"]({
        chatId: direct.chatId,
        beforeSeq: 100,
        limit: 10,
      }).pipe(Effect.flip),
      { reason: "unavailable" },
    );
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);

it.effect("exposes a send id only to its author in live, backlog, history and summaries", () =>
  Effect.gen(function* () {
    const { chat, repo, person, direct } = yield* seed;
    const other = { ...person, personId: KinPersonId.make("second-viewer") };
    yield* repo.insertPerson({
      ...other,
      handle: "second",
      displayName: "Second",
      githubLogin: null,
      createdAt: direct.createdAt,
    });
    yield* repo.addMember({
      ...direct,
      memberId: KinMemberId.make("second-member"),
      principal: other,
      role: "member",
      joinedAt: direct.createdAt,
      leftAt: null,
      mutedUntil: null,
    });
    const ownEvents = yield* Stream.toQueue(chat.subscribe(person, { chatId: direct.chatId }), {
      capacity: "unbounded",
    });
    const otherEvents = yield* Stream.toQueue(chat.subscribe(other, { chatId: direct.chatId }), {
      capacity: "unbounded",
    });
    yield* Queue.take(ownEvents);
    yield* Queue.take(otherEvents);
    const sent = yield* chat.send(person, {
      chatId: direct.chatId,
      body: "Hello",
      clientMessageId: "pending-bubble",
    });
    assert.strictEqual(sent.clientMessageId, "pending-bubble");
    for (const [viewer, events, expected] of [
      [person, ownEvents, "pending-bubble"],
      [other, otherEvents, undefined],
    ] as const) {
      const live = yield* Queue.take(events);
      assert.strictEqual(live._tag, "message");
      if (live._tag === "message") {
        assert.strictEqual(live.message.clientMessageId, expected);
        assert.strictEqual(Object.hasOwn(live.message, "clientMessageId"), expected !== undefined);
      }
      const history = yield* chat.history(viewer, {
        chatId: direct.chatId,
        beforeSeq: 100,
        limit: 10,
      });
      assert.strictEqual(history.messages[0]?.clientMessageId, expected);
      const backlog = Option.getOrThrow(
        yield* Stream.runHead(chat.subscribe(viewer, { chatId: direct.chatId, afterSeq: 0 })),
      );
      if (backlog._tag !== "backlog") return assert.fail("Expected backlog");
      assert.strictEqual(backlog.messages[0]?.clientMessageId, expected);
      const list = Option.getOrThrow(yield* Stream.runHead(chat.subscribeChats([viewer], {})));
      if (list._tag !== "snapshot") return assert.fail("Expected snapshot");
      assert.strictEqual(list.chats[0]?.lastMessage?.clientMessageId, expected);
    }
    assert.strictEqual(
      (yield* chat.send(person, {
        chatId: direct.chatId,
        body: "Hello",
        clientMessageId: "pending-bubble",
      })).clientMessageId,
      "pending-bubble",
    );
  }).pipe(Effect.provide(root.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
);
