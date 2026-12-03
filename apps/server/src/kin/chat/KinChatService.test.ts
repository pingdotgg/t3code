// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { pairSession } from "../auth/ProofKeySessions.testkit.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import { deletePendingAttachment, sessionUploadOwner } from "../../assets/AttachmentUpload.ts";
import {
  recordTestUploadOwner,
  TEST_UPLOAD_OWNER,
  testUploadOwner,
  withoutOwnerRecords,
} from "../../assets/AttachmentUpload.testkit.ts";
import * as ServerConfig from "../../config.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as AttachmentStore from "./KinAttachmentStore.ts";
import { authorizeAttachmentRead, authorizeAttachmentServe } from "./attachmentAccess.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { KinServer, type Services as KinServices } from "../KinServer.ts";
import { billPhotoPreviewId } from "../work/billPhotoForModel.ts";
import { environment } from "./TaskCard.testkit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { CommandId } from "@t3tools/contracts";
import { bindShellChange } from "../shell/changes.ts";
import * as KinShell from "../shell/KinShell.ts";
import { startWakeupRun, authorityLayer, startAgentWakeup } from "./WakeupAuthority.testkit.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  AuthKinChatScope,
  AuthStandardClientScopes,
  EnvironmentId,
  KinAgentId,
  KinChatId,
  KinMemberId,
  type KinChatListEvent,
  type KinChatStreamEvent,
  KinActionId,
  KinMessageId,
  KinMessagesSendInput,
  kinApprovalWidgetId,
  KinOrgId,
  KinPersonId,
  type KinReactionEmoji,
  KinTaskCardState,
  KinWaitingId,
  type KinWaitingItem,
  KinWakeupId,
  KinWidgetId,
  ProviderInstanceId,
  ThreadId,
  DEFAULT_SERVER_SETTINGS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { ownerPrivateChat } from "./ownerPrivateChat.ts";
import * as Hub from "./KinChatHub.ts";
import * as RefreshHub from "./KinRefreshHub.ts";
import * as Repository from "./KinChatRepository.ts";
import * as Identity from "./KinIdentity.ts";
import * as Service from "./KinChatService.ts";
import { withLinks } from "./messageLinks.ts";
import * as VisualHosts from "./KinVisualHosts.ts";
import * as Presence from "../reply/KinPresence.ts";
import * as ChatWake from "../lead/ChatWake.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import * as LevelGate from "../lead/LevelGate.ts";
import * as Reach from "../lead/Reach.ts";
import { attachChangeCard, proposeChange, readProfile } from "../work/companyProfile.ts";

const decodeKinOrgId = Schema.decodeSync(KinOrgId);
const decodeKinPersonId = Schema.decodeSync(KinPersonId);
const decodeKinWaitingId = Schema.decodeSync(KinWaitingId);
const decodeKinChatId = Schema.decodeSync(KinChatId);
const decodeKinMemberId = Schema.decodeSync(KinMemberId);
const decodeThreadId = Schema.decodeSync(ThreadId);
const decodeTask = Schema.decodeUnknownEffect(KinTaskCardState);
const decodeSend = Schema.decodeUnknownEffect(KinMessagesSendInput);
const database = authorityLayer;
const repositories = Layer.provideMerge(Repository.layer, database);
const dependencies = Layer.provideMerge(Layer.merge(Hub.layer, RefreshHub.layer), repositories);
const layer = Layer.provideMerge(Service.layer, dependencies).pipe(Layer.provideMerge(environment));
/**
 * The owner settles the first of his waiting rows a co-owner's list reads, the moment it read it:
 * an answer committing while her list is being opened.
 */
const answeredAsRead = Layer.effect(
  Repository.KinChatRepository,
  Effect.gen(function* () {
    const repo = yield* Repository.KinChatRepository;
    const hub = yield* Hub.KinChatHub;
    const sql = yield* SqlClient.SqlClient;
    let answered = false;
    const answer = (item: KinWaitingItem) =>
      Effect.gen(function* () {
        answered = true;
        const resolved = { ...item, resolvedAt: timestamp, resolution: "answered" };
        yield* sql`UPDATE kin_waiting SET resolved_at = ${timestamp}, resolution = 'answered'
          WHERE org_id = ${item.orgId} AND waiting_id = ${item.waitingId}`.pipe(Effect.orDie);
        yield* hub.publish({ type: "waiting.updated", orgId: item.orgId, item: resolved });
      });
    return Repository.KinChatRepository.of({
      ...repo,
      listOwnersOpenWaiting: (input) =>
        repo
          .listOwnersOpenWaiting(input)
          .pipe(
            Effect.tap((rows) =>
              answered || rows[0] === undefined ? Effect.void : answer(rows[0]),
            ),
          ),
    });
  }),
);
const answeredAsReadLayer = Layer.provideMerge(
  Service.layer,
  Layer.provideMerge(answeredAsRead, dependencies),
).pipe(Layer.provideMerge(environment));
const attachmentLayer = Layer.provideMerge(
  Service.layer,
  Layer.provideMerge(
    AttachmentStore.layer.pipe(
      Layer.provideMerge(DocumentText.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-kin-attachments-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
    dependencies,
  ),
).pipe(Layer.provideMerge(environment));
// Two claims of one upload both reach its size check before either goes on, as racing sends can.
const pendingStatsMeet = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const arrived = yield* Ref.make(0);
    const both = yield* Deferred.make<void>();
    return {
      ...fileSystem,
      stat: (path: string) =>
        NodePath.basename(path).startsWith("pending-")
          ? Ref.updateAndGet(arrived, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 2 ? Deferred.succeed(both, undefined) : Effect.void,
              ),
              Effect.andThen(Deferred.await(both)),
              Effect.andThen(fileSystem.stat(path)),
            )
          : fileSystem.stat(path),
    };
  }),
);
// Files lands dark; a host that turned it on takes a person's file mentions.
const filesOnLayer = attachmentLayer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ KIN_FILES_ENABLED: true }))),
);
const racingAttachmentLayer = Layer.provideMerge(
  Service.layer,
  Layer.provideMerge(
    AttachmentStore.layer.pipe(
      Layer.provide(pendingStatsMeet),
      Layer.provideMerge(DocumentText.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-kin-race-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
    dependencies,
  ),
).pipe(Layer.provideMerge(environment));
// A one-pixel PNG is not needed: the store checks size and name, never pixels.
const PHOTO_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const uploadPhoto = Effect.fn("test.uploadPhoto")(function* (
  name: string,
  owner = TEST_UPLOAD_OWNER,
) {
  const config = yield* ServerConfig.ServerConfig;
  const id = createPendingAttachmentId();
  NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${id}.png`), PHOTO_BYTES);
  recordTestUploadOwner(config.attachmentsDir, id, owner);
  return {
    type: "image" as const,
    id,
    name,
    mimeType: "image/png",
    sizeBytes: PHOTO_BYTES.byteLength,
  };
});
const storedFiles = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return withoutOwnerRecords(NodeFS.readdirSync(config.attachmentsDir)).toSorted();
});
const presenceLayer = Layer.provideMerge(
  Service.layer,
  Layer.provideMerge(Presence.layer, dependencies),
).pipe(Layer.provideMerge(environment));
const clearLayer = Layer.provideMerge(
  Service.layer,
  Layer.provideMerge(
    AttachmentStore.layer.pipe(
      Layer.provideMerge(DocumentText.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-kin-clear-" })),
      Layer.provideMerge(NodeServices.layer),
    ),
    Layer.provideMerge(Presence.layer, dependencies),
  ),
).pipe(Layer.provideMerge(environment));
/** Row counts of every Kin table, to show what an operation touched and what it left alone. */
const kinRowCounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name LIKE 'kin_%' ORDER BY name`;
  const counts: Record<string, number> = {};
  for (const { name } of tables)
    counts[name] = (yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM ${sql(name)}`)[0]!.n;
  return counts;
});
const namedIdentityLayer = (ownerDisplayName: string) =>
  Identity.KinIdentity.layer.pipe(
    Layer.provide(
      Layer.succeed(Identity.KinIdentityConfig, {
        orgName: "Kin",
        ownerHandle: "owner",
        ownerDisplayName,
      }),
    ),
  );
const identityLayer = namedIdentityLayer("Owner");
const session: AuthenticatedSession = {
  sessionId: Schema.decodeSync(AuthSessionId)("session"),
  subject: "browser",
  method: "browser-session-cookie",
  scopes: AuthStandardClientScopes,
};
const agentId = Schema.decodeSync(KinAgentId)("lead");
const threadId = decodeThreadId("lead-thread");
const caller: McpInvocationScope = {
  environmentId: Schema.decodeSync(EnvironmentId)("environment"),
  capabilities: new Set(),
  issuedAt: 0,
  requestNamespace: "test",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "provider-session",
    providerInstanceId: Schema.decodeSync(ProviderInstanceId)("provider"),
  },
};
const timestamp = "1970-01-01T00:00:00.000Z";
const state = Schema.decodeSync(KinTaskCardState)({
  taskId: "worker",
  environmentId: "environment",
  threadId: decodeThreadId("worker"),
  remoteEnvironmentId: null,
  title: "Work",
  model: null,
  status: "working",
  pullRequests: [],
  lastError: null,
  updatedAt: timestamp,
});
const seed = Effect.fn("test.seed")(function* (
  notice = false,
  names?: { readonly owner: string; readonly agent: string },
) {
  const repo = yield* Repository.KinChatRepository;
  const service = yield* Service.KinChatService;
  const identity = yield* Identity.KinIdentity.pipe(
    Effect.provide(names === undefined ? identityLayer : namedIdentityLayer(names.owner)),
  );
  yield* pairSession(session.sessionId);
  const [person] = yield* identity.resolve(session);
  assert.isDefined(person);
  yield* repo.insertAgent({
    orgId: person.orgId,
    agentId,
    ownerPersonId: person.personId,
    displayName: names?.agent ?? "Lead",
    role: "lead",
    createdAt: timestamp,
  });
  yield* identity.registerAgentThread({ orgId: person.orgId, agentId, threadId });
  const chat = yield* service.createDirect(person, { orgId: person.orgId, agentId });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id)
    VALUES (${agentId}, ${person.orgId}, ${names?.agent ?? "Lead"}, 0, '{}', '[]', ${chat.chatId})`;
  const prompt = notice
    ? undefined
    : yield* service.send(person, {
        chatId: chat.chatId,
        body: "Owner question",
        clientMessageId: "seed-human",
      });
  yield* startAgentWakeup({
    orgId: person.orgId,
    agentId,
    threadId,
    ...(prompt === undefined ? {} : { message: prompt }),
  });
  yield* startWakeupRun(state.threadId!, "worker");
  const agent = yield* identity.resolveAgent(caller);
  return { repo, service, identity, person, agent, chat };
});

it.effect("reopening a former reader's direct chat ends its old thread", () =>
  Effect.gen(function* () {
    const { repo, service, identity, person } = yield* seed();
    const sql = yield* SqlClient.SqlClient;
    const { orgId } = person;
    const meera = KinPersonId.make("meera");
    const viewer = { ...person, personId: meera };
    yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, created_at, access)
      VALUES (${orgId}, ${meera}, 'meera', 'Meera', ${timestamp}, 'co_owner')`;
    const chat = yield* service.createDirect(viewer, { orgId, agentId });
    const member = (yield* repo.listMembers(chat)).find((row) => row.principal._tag === "person")!;
    yield* repo.leaveChat({ ...member, leftAt: timestamp });
    const former = ThreadId.make("kin:meera-former");
    yield* identity.registerAgentThread({ orgId, agentId, threadId: former, chatId: chat.chatId });
    assert.strictEqual(
      (yield* service.createDirect(viewer, { orgId, agentId })).chatId,
      chat.chatId,
    );
    const [thread] = yield* sql<{ ended_at: string | null }>`SELECT ended_at FROM kin_agent_threads
      WHERE org_id = ${orgId} AND thread_id = ${former}`;
    assert.isString(thread?.ended_at);
  }).pipe(Effect.provide(layer)),
);

const progressSettings = Effect.fnUntraced(function* (flipOnRead = false) {
  const settings = yield* Ref.make({
    ...DEFAULT_SERVER_SETTINGS,
    kinClearUpdatesAfterReply: true,
  });
  const changes = yield* PubSub.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
  const drained = yield* Queue.unbounded<void>();
  const update = (patch: Partial<typeof DEFAULT_SERVER_SETTINGS>) =>
    Ref.updateAndGet(settings, (value) => ({ ...value, ...patch })).pipe(
      Effect.tap((value) => PubSub.publish(changes, value)),
    );
  const configured = layer.pipe(
    Layer.provide(
      Layer.mock(ServerSettingsService)({
        getSettings: Ref.get(settings).pipe(
          Effect.tap((value) =>
            flipOnRead && value.kinClearUpdatesAfterReply
              ? update({ kinClearUpdatesAfterReply: false })
              : Effect.void,
          ),
        ),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes).pipe(
          Effect.map((subscription) =>
            Stream.fromSubscription(subscription).pipe(
              Stream.flatMap((value) =>
                Stream.concat(
                  Stream.succeed(value),
                  Stream.fromEffect(Queue.offer(drained, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      }),
    ),
  );
  return { configured, settings, update, drained };
});

describe("KinChatService", () => {
  it.effect.each([
    ["sends the progress-update setting to an open chat at its current cursor", "single"],
    ["ignores unrelated settings on open chats", "unrelated"],
    ["sends the progress-update setting to both open viewers", "both"],
    ["sends repeated progress-update settings only once", "repeat"],
    ["catches the progress-update setting changing during the opening backlog", "opening"],
  ] as const)("%s", ([, scenario]) =>
    Effect.gen(function* () {
      const { configured, update, drained } = yield* progressSettings(scenario === "opening");
      yield* Effect.gen(function* () {
        const {
          repo,
          service,
          person: rhea,
          chat,
        } = yield* seed(false, {
          owner: "Rhea",
          agent: "Finance",
        });
        const { orgId } = rhea;
        const viewers = [rhea];
        if (scenario === "both") {
          const meera = { ...rhea, personId: KinPersonId.make("meera") };
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
              VALUES (${meera.personId}, ${orgId}, 'meera', 'Meera', ${timestamp}, 'co_owner')`;
          yield* repo.addMember({
            orgId,
            chatId: chat.chatId,
            memberId: KinMemberId.make("meera-chat"),
            principal: { _tag: "person", personId: meera.personId },
            role: "member",
            joinedAt: timestamp,
            leftAt: null,
            mutedUntil: null,
          });
          viewers.push(meera);
        }
        const streams = yield* Effect.forEach(viewers, (viewer) =>
          Effect.gen(function* () {
            const events = yield* Stream.toQueue(
              service.subscribe(viewer, { chatId: chat.chatId }),
              { capacity: "unbounded" },
            );
            const opened = yield* Queue.take(events);
            if (opened._tag !== "backlog") return assert.fail("Expected the opening backlog");
            assert.propertyVal(opened, "clearUpdates", true);
            return { events, opened };
          }),
        );

        if (scenario === "unrelated") {
          yield* update({ kinTriggerSendOnly: !DEFAULT_SERVER_SETTINGS.kinTriggerSendOnly });
        } else {
          if (scenario !== "opening") yield* update({ kinClearUpdatesAfterReply: false });
          for (const { events, opened } of streams) {
            assert.deepStrictEqual(yield* Queue.take(events), {
              _tag: "backlog",
              lastSeq: opened.lastSeq,
              lastChangeSeq: opened.lastChangeSeq,
              messages: [],
              widgets: [],
              clearUpdates: false,
            });
          }
        }
        if (scenario === "unrelated" || scenario === "repeat") {
          // Send the marker after the settings feed has yielded the event to the merge.
          yield* Queue.take(drained);
          if (scenario === "repeat") {
            yield* update({ kinClearUpdatesAfterReply: false });
            yield* Queue.take(drained);
          }
          const marker = yield* service.send(rhea, {
            chatId: chat.chatId,
            body: "Tidewater Freight",
            clientMessageId: "after-setting",
          });
          assert.deepStrictEqual(yield* Queue.take(streams[0]!.events), {
            _tag: "message",
            message: marker,
          });
        }
      }).pipe(Effect.provide(configured));
    }).pipe(Effect.scoped),
  );

  it.effect("both chat backlogs carry the host's current progress-update setting", () =>
    Effect.gen(function* () {
      const { configured, settings } = yield* progressSettings();
      yield* Effect.gen(function* () {
        const { service, person, chat } = yield* seed(false, { owner: "Rhea", agent: "Finance" });
        const backlogs = service
          .subscribe(person, { chatId: chat.chatId })
          .pipe(Stream.filter((event) => event._tag === "backlog"));
        const events = yield* Stream.toPull(backlogs);
        const [opened] = yield* events;
        assert.strictEqual(opened?._tag, "backlog");
        if (opened?._tag !== "backlog") return;
        assert.propertyVal(opened, "clearUpdates", true);
        yield* Ref.update(settings, (value) => ({ ...value, kinClearUpdatesAfterReply: false }));
        for (let n = 0; n < 100; n += 1) {
          yield* service.send(person, {
            chatId: chat.chatId,
            body: `Loading slot ${n + 1}`,
            clientMessageId: `loading-slot-${n + 1}`,
          });
        }
        const [checkpoint] = yield* events;
        assert.strictEqual(checkpoint?._tag, "backlog");
        assert.propertyVal(checkpoint, "clearUpdates", false);
      }).pipe(Effect.provide(configured));
    }).pipe(Effect.scoped),
  );

  it.effect("a reply group spends the last available notice once", () =>
    Effect.gen(function* () {
      const { service, person, agent, chat } = yield* seed(true);
      const sql = yield* SqlClient.SqlClient;
      for (let n = 0; n < 9; n++) {
        yield* sql`INSERT INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
          author_role, kind, body, mentions_json, status, created_at)
          VALUES (${`prior-${n}`}, ${person.orgId}, ${chat.chatId}, ${1000 + n}, 'system',
            'member', 'text', 'Earlier notice', '[]', 'posted', ${timestamp})`;
        yield* sql`INSERT INTO kin_floor_notices (org_id, message_id, chat_id, agent_id, posted_at)
          VALUES (${person.orgId}, ${`prior-${n}`}, ${chat.chatId}, ${agentId}, 0)`;
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const [i, body] of ["First.", "Second.", "Third."].entries())
            yield* service.send(agent, {
              chatId: chat.chatId,
              clientMessageId: i === 0 ? "reply:group" : `reply:group~b${i + 1}`,
              body,
              intent: "evidence",
              reply: true,
            });
        }),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT COUNT(*) AS count FROM kin_floor_notices WHERE org_id = ${person.orgId}`,
        [{ count: 10 }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a person's uploads with the message and takes them from nobody else", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const photo = yield* uploadPhoto("whiteboard.png");
      const send = {
        chatId: chat.chatId,
        body: "",
        clientMessageId: "photo",
        attachments: [photo],
        uploader: TEST_UPLOAD_OWNER,
      };
      const message = yield* service.send(person, send);
      const [stored] = message.attachments ?? [];
      assert.deepStrictEqual(message.attachments, [{ ...photo, id: stored!.id }]);
      assert.match(stored!.id, /^kin-chat-/);
      assert.deepStrictEqual(yield* storedFiles, [`${stored!.id}.png`]);
      assert.deepStrictEqual(
        yield* sql`SELECT chat_id, message_id FROM kin_message_attachments WHERE attachment_id = ${stored!.id}`,
        [{ chat_id: chat.chatId, message_id: message.messageId }],
      );
      // A resend after a lost reply finds the message; the upload it named is already gone.
      assert.deepStrictEqual(yield* service.send(person, send), message);
      assert.deepStrictEqual(
        (yield* service.history(person, {
          chatId: chat.chatId,
          beforeSeq: message.seq + 1,
          limit: 1,
        })).messages[0]?.attachments,
        message.attachments,
      );

      const refusals = [
        // A file some message already holds is never attached again, here or in another chat.
        [person, { ...send, clientMessageId: "again", attachments: [stored!] }, "invalid_state"],
        [agent, { ...send, clientMessageId: "agent", intent: "answer" as const }, "invalid_state"],
        [person, { ...send, clientMessageId: "empty", attachments: [] }, "invalid_state"],
      ] as const;
      for (const [sender, input, reason] of refusals)
        assert.include(yield* service.send(sender, input).pipe(Effect.flip), { reason });

      const outsider = { ...person, personId: decodeKinPersonId("outsider") };
      yield* repo.insertPerson({
        ...outsider,
        handle: "outsider",
        displayName: "Outsider",
        githubLogin: null,
        createdAt: timestamp,
      });
      const theirs = yield* uploadPhoto("theirs.png");
      assert.include(
        yield* service
          .send(outsider, { ...send, clientMessageId: "outsider", attachments: [theirs] })
          .pipe(Effect.flip),
        { reason: "not_found" },
      );
      // Nothing of the outsider's was copied into the chat's keeping.
      assert.deepStrictEqual(
        yield* storedFiles,
        [`${theirs.id}.png`, `${stored!.id}.png`].toSorted(),
      );
    }).pipe(Effect.provide(attachmentLayer)),
  );

  it.effect("claims and deletes only the sender's own uploads", () =>
    Effect.gen(function* () {
      const { repo, service, identity, person, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const memberId = KinPersonId.make("suraj");
      const memberSession = {
        ...session,
        sessionId: AuthSessionId.make("member-session"),
        scopes: [AuthKinChatScope],
      };
      yield* repo.insertPerson({
        orgId: person.orgId,
        personId: memberId,
        handle: "suraj",
        displayName: "Suraj",
        githubLogin: null,
        createdAt: timestamp,
      });
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at) VALUES (${memberSession.sessionId}, ${person.orgId}, ${memberId}, 0)`;
      const members = yield* identity.resolve(memberSession);
      yield* repo.insertAgent({
        orgId: person.orgId,
        agentId: KinAgentId.make("suraj-lead"),
        ownerPersonId: memberId,
        displayName: "Suraj lead",
        role: "lead",
        createdAt: timestamp,
      });
      const own = yield* service.createDirect(members, {
        orgId: person.orgId,
        agentId: KinAgentId.make("suraj-lead"),
      });
      const ownersUpload = yield* uploadPhoto("owner.png", testUploadOwner(session.sessionId));
      const membersOwner = testUploadOwner(memberSession.sessionId);
      assert.include(
        yield* service
          .send(members, {
            chatId: own.chatId,
            body: "",
            clientMessageId: "taken",
            attachments: [ownersUpload],
            uploader: membersOwner,
          })
          .pipe(Effect.flip),
        { reason: "invalid_state" },
      );
      yield* deletePendingAttachment(ownersUpload.id, membersOwner);
      assert.deepStrictEqual(yield* storedFiles, [`${ownersUpload.id}.png`]);
      const kept = yield* service.send(person, {
        chatId: chat.chatId,
        body: "",
        clientMessageId: "kept",
        attachments: [ownersUpload],
        uploader: testUploadOwner(session.sessionId),
      });
      assert.match(kept.attachments![0]!.id, /^kin-chat-/);
    }).pipe(Effect.provide(attachmentLayer)),
  );

  it.effect("lands one upload in at most one message when two sends race for it", () =>
    Effect.gen(function* () {
      const { service, person, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const upload = yield* uploadPhoto("race.png");
      const send = (clientMessageId: string) =>
        service.send(person, {
          chatId: chat.chatId,
          body: "",
          clientMessageId,
          attachments: [upload],
          uploader: TEST_UPLOAD_OWNER,
        });
      const results = yield* Effect.forEach(
        ["first", "second"],
        (clientMessageId) => Effect.result(send(clientMessageId)),
        { concurrency: "unbounded" },
      );
      assert.strictEqual(results.filter((result) => result._tag === "Success").length, 1);
      const rows = yield* sql<{
        attachment_id: string;
      }>`SELECT attachment_id FROM kin_message_attachments`;
      assert.strictEqual(rows.length, 1);
      assert.deepStrictEqual(yield* storedFiles, [`${rows[0]!.attachment_id}.png`]);
    }).pipe(Effect.provide(racingAttachmentLayer)),
  );

  it.effect("hands a stored file only to people in its chat", () =>
    Effect.gen(function* () {
      const { repo, service, identity, person, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const memberId = KinPersonId.make("zoya");
      const memberSession = {
        ...session,
        sessionId: AuthSessionId.make("member-session"),
        scopes: [AuthKinChatScope],
      };
      yield* repo.insertPerson({
        orgId: person.orgId,
        personId: memberId,
        handle: "zoya",
        displayName: "Zoya",
        githubLogin: null,
        createdAt: timestamp,
      });
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at) VALUES (${memberSession.sessionId}, ${person.orgId}, ${memberId}, 0)`;
      const members = yield* identity.resolve(memberSession);
      const ownAgent = KinAgentId.make("zoya-lead");
      yield* repo.insertAgent({
        orgId: person.orgId,
        agentId: ownAgent,
        ownerPersonId: memberId,
        displayName: "Zoya lead",
        role: "lead",
        createdAt: timestamp,
      });
      const own = yield* service.createDirect(members, { orgId: person.orgId, agentId: ownAgent });
      const send = { body: "", clientMessageId: "photo", uploader: TEST_UPLOAD_OWNER };
      const ownersFile = (yield* service.send(person, {
        ...send,
        chatId: chat.chatId,
        attachments: [yield* uploadPhoto("owner.png")],
      })).attachments![0]!.id;
      const membersMessage = yield* service.send(members, {
        ...send,
        chatId: own.chatId,
        attachments: [yield* uploadPhoto("member.png")],
      });
      const membersFile = membersMessage.attachments![0]!.id;
      const pending = (yield* uploadPhoto("pending.png")).id;

      // Her upload goes only into a chat she may post in, and only her own upload goes at all.
      const hers = sessionUploadOwner(memberSession);
      const stray = yield* uploadPhoto("stray.png", hers);
      const refusedSend = (chatId: KinChatId, attachment: typeof stray) =>
        service
          .send(members, {
            ...send,
            clientMessageId: `refused-${attachment.name}`,
            chatId,
            attachments: [attachment],
            uploader: hers,
          })
          .pipe(Effect.flip);
      yield* refusedSend(chat.chatId, stray);
      yield* refusedSend(own.chatId, yield* uploadPhoto("owners-pending.png"));
      const kept = yield* service.send(members, {
        ...send,
        clientMessageId: "stray-home",
        chatId: own.chatId,
        attachments: [stray],
        uploader: hers,
      });
      const strayFile = kept.attachments![0]!.id;

      const kin = Option.some(
        Context.make(Identity.KinIdentity, identity).pipe(
          Context.add(Service.KinChatService, service),
          Context.add(SqlClient.SqlClient, sql),
        ),
      );
      const read = (reader: AuthenticatedSession, attachmentId: string, host = kin) =>
        authorizeAttachmentRead(reader, { _tag: "attachment", attachmentId }, host).pipe(
          Effect.as("served"),
          Effect.catchTags({ AssetAttachmentNotFoundError: () => Effect.succeed("refused") }),
        );
      // The same file under the names a path or a case-blind disk would still resolve.
      const aliases = (id: string) => [
        id,
        id.toUpperCase(),
        `./${id}`,
        `/${id}`,
        `x/../${id}`,
        id.replace("kin", "\u212Ain"),
      ];
      const cases = [
        [session, [ownersFile], "served"],
        [memberSession, [membersFile], "served"],
        // The teammate reaches nothing of the owner's chat, by any name for it.
        [memberSession, aliases(ownersFile), "refused"],
        [session, aliases(strayFile), "refused"],
        // Holding every other scope does not put the owner in the teammate's chat.
        [session, aliases(membersFile), "refused"],
        // A Kin id no message holds, and an upload no message has claimed.
        [session, ["kin-chat-00000000-0000-4000-8000-000000000000"], "refused"],
        [memberSession, ["kin-chat-00000000-0000-4000-8000-000000000000", pending], "refused"],
        // Thread attachments stay with sessions that may read threads.
        [session, [pending], "served"],
      ] as const;
      for (const [reader, ids, expected] of cases)
        for (const id of ids) assert.strictEqual(yield* read(reader, id), expected, id);
      assert.strictEqual(yield* read(session, ownersFile, Option.none()), "refused");

      // A bill's file opens for the owner level whoever added it (`work/bills.ts`), never a member.
      for (const [file, chatId, by] of [
        [membersFile, own.chatId, memberId],
        [ownersFile, chat.chatId, person.personId],
      ] as const)
        yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id,
            name, file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id,
            widget_id, added_by_person_id, added_at, state, preview_id)
          VALUES (${person.orgId}, ${by.padEnd(64, "0")}, ${file}, ${chatId},
            'm', 'bill.png', 'image', 'image/png', 8, 'b', 0, ${agentId}, ${chatId}, 'w', ${by}, 0,
            'read', ${billPhotoPreviewId(file)})`;
      assert.strictEqual(yield* read(session, membersFile), "served");
      assert.strictEqual(yield* read(memberSession, ownersFile), "refused");
      // A file in Files never opens by a shared asset link, not even for the owner: its bytes go
      // only through Files' own route, to the requester's own session (`files/http.test.ts`).
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${memberId}`;
      yield* sql`INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key,
          disk_name, disk_key, audience, sha256, created_at, changed_at, changed_by_kind)
        VALUES (${person.orgId}, 'F-1', 1, 'folder', NULL, '', '', '', '', 'team', NULL, 0, 0, 'system'),
          (${person.orgId}, 'F-2', 2, 'folder', 'F-1', 'Money', 'money', 'Money', 'money', 'owners', NULL, 0, 0, 'system'),
          (${person.orgId}, 'F-3', 3, 'file', 'F-1', 'Brief.txt', 'brief.txt', 'Brief.txt', 'brief.txt', NULL, 'team-sha', 0, 0, 'system'),
          (${person.orgId}, 'F-4', 4, 'file', 'F-2', 'Pay.txt', 'pay.txt', 'Pay.txt', 'pay.txt', NULL, 'money-sha', 0, 0, 'system')`;
      const teamCopy = "kin-chat-33333333-3333-4333-8333-333333333333-txt";
      const moneyCopy = "kin-chat-44444444-4444-4444-8444-444444444444-txt";
      yield* sql`INSERT INTO kin_file_copies (org_id, sha256, attachment_id, bytes, made_at)
        VALUES (${person.orgId}, 'team-sha', ${teamCopy}, 1, 0),
          (${person.orgId}, 'money-sha', ${moneyCopy}, 1, 0)`;
      assert.deepStrictEqual(
        [
          yield* read(memberSession, teamCopy),
          yield* read(memberSession, moneyCopy),
          yield* read(session, moneyCopy),
        ],
        ["refused", "refused", "refused"],
      );
      const preview = billPhotoPreviewId(ownersFile)!;
      assert.strictEqual(yield* read(session, preview), "served");
      yield* sql`WITH RECURSIVE history(n) AS (
          VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 4998
        ) INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id,
          name, file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id,
          widget_id, added_by_person_id, added_at, state, preview_id)
        SELECT ${person.orgId}, 'old-' || n, 'old-' || n, ${chat.chatId}, 'm',
          'old.jpg', 'image', 'image/jpeg', 8, 'history', n, ${agentId}, ${chat.chatId},
          'w', ${person.personId}, 0, 'read', 'old-preview-' || n FROM history`;
      const serve = (id: string, reader: AuthSessionId | undefined, host = kin) =>
        authorizeAttachmentServe(reader, id).pipe(
          Effect.provideService(KinServer, {
            services: host as Option.Option<Context.Context<KinServices>>,
            subscribeForViewer: Option.none(),
            taskCardUpdater: Layer.empty,
          }),
          Effect.provide(
            Layer.mock(SessionStore.SessionStore)({
              cookieName: "test",
              legacyCookieName: undefined,
              getActive: (id) =>
                Effect.succeed(
                  Option.fromNullishOr(
                    [session, memberSession].find((one) => one.sessionId === id),
                  ),
                ),
            }),
          ),
        );
      const lookups: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const observe: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          const query = statement.compile();
          if (/SELECT attachment_id AS id.*FROM kin_bill_reads/s.test(query[0]))
            lookups.push(query);
          return statement;
        });
      assert.isTrue(
        yield* serve(preview, session.sessionId).pipe(
          Effect.provideService(Statement.CurrentTransformer, observe),
        ),
      );
      assert.lengthOf(lookups, 1);
      const [query, params] = lookups[0]!;
      const [plan] = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.lengthOf(yield* sql.unsafe(query, params), 1);
      assert.match(plan!.detail, /idx_kin_bill_reads_preview.*org_id=\? AND preview_id=\?/);
      assert.isFalse(yield* serve(preview, undefined));

      for (const id of aliases(preview))
        assert.strictEqual(yield* read(memberSession, id), "refused");
      assert.strictEqual(yield* read(memberSession, strayFile), "served");
      assert.strictEqual(yield* read(memberSession, billPhotoPreviewId(strayFile)!), "refused");
      // The copy opens and closes with its original: a co-owner only while one, no other company.
      const membersPreview = billPhotoPreviewId(membersFile)!;
      assert.strictEqual(yield* read(memberSession, membersPreview), "served");
      const access = (level: "co_owner" | "member") =>
        sql`UPDATE kin_people SET access = ${level}
          WHERE org_id = ${person.orgId} AND person_id = ${memberId}`;
      yield* access("co_owner");
      assert.deepStrictEqual(
        [yield* read(memberSession, ownersFile), yield* read(memberSession, preview)],
        ["served", "served"],
      );
      yield* access("member");
      assert.deepStrictEqual(
        [yield* read(memberSession, ownersFile), yield* read(memberSession, preview)],
        ["refused", "refused"],
      );
      // One host serves one company, so a person of another is put in front of the check by hand.
      const otherOrg = KinOrgId.make("org-tidewater-freight");
      const arjun = KinPersonId.make("arjun");
      yield* sql`INSERT INTO kin_orgs (org_id, name, created_at)
        VALUES (${otherOrg}, 'Tidewater Freight', ${timestamp})`;
      yield* repo.insertPerson({
        orgId: otherOrg,
        personId: arjun,
        handle: "arjun",
        displayName: "Arjun",
        githubLogin: null,
        createdAt: timestamp,
      });
      yield* sql`UPDATE kin_people SET access = 'owner' WHERE org_id = ${otherOrg}`;
      const elsewhere = Option.map(kin, (services) =>
        Context.add(services, Identity.KinIdentity, {
          ...identity,
          resolve: () => Effect.succeed([{ _tag: "person", orgId: otherOrg, personId: arjun }]),
        }),
      );
      for (const id of [ownersFile, preview, membersFile, membersPreview])
        assert.strictEqual(yield* read(session, id, elsewhere), "refused", id);
      assert.deepStrictEqual(
        [
          yield* serve(preview, session.sessionId, elsewhere),
          yield* serve(billPhotoPreviewId(strayFile)!, session.sessionId, elsewhere),
        ],
        [false, false],
      );
      // A copy id that exists only in another company tells Arjun nothing: the same refusal and
      // the same statements, in the same order, as an id that exists nowhere, bar the id itself.
      const traced = (id: string) =>
        Effect.gen(function* () {
          const seen: Array<string> = [];
          const observe: Statement.Transformer = (statement) =>
            Effect.sync(() => {
              const [text, params] = statement.compile();
              seen.push(JSON.stringify([text, params.map((one) => (one === id ? "<id>" : one))]));
              return statement;
            });
          const refusal = yield* authorizeAttachmentRead(
            session,
            { _tag: "attachment", attachmentId: id },
            elsewhere,
          ).pipe(Effect.flip, Effect.provideService(Statement.CurrentTransformer, observe));
          return { refusal: JSON.stringify(refusal).replaceAll(id, "<id>"), seen };
        });
      const nowhere = billPhotoPreviewId(strayFile)!;
      assert.lengthOf(
        yield* sql`SELECT 1 FROM kin_bill_reads WHERE preview_id IN (${preview}, ${nowhere})`,
        1,
      );
      const [existsElsewhere, existsNowhere] = [yield* traced(preview), yield* traced(nowhere)];
      assert.isAbove(existsNowhere.seen.length, 0);
      assert.deepStrictEqual(existsElsewhere, existsNowhere);

      yield* sql`UPDATE kin_chat_members SET left_at = ${timestamp} WHERE chat_id = ${own.chatId} AND person_id = ${memberId}`;
      assert.strictEqual(yield* read(memberSession, membersFile), "refused");
      assert.strictEqual(yield* read(memberSession, membersPreview), "refused");

      // Added to a group later, they get its files from their join on, never one from before.
      const group = KinChatId.make("files-group");
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, title, last_seq, created_at)
        VALUES (${group}, ${person.orgId}, 'team_group', 'Files', 0, ${timestamp})`;
      const joinGroup = (id: string, personId: KinPersonId, role: "owner" | "member") =>
        repo.addMember({
          orgId: person.orgId,
          chatId: group,
          memberId: KinMemberId.make(id),
          principal: { _tag: "person", personId },
          role,
          joinedAt: timestamp,
          leftAt: null,
          mutedUntil: null,
        });
      yield* joinGroup("files-owner", person.personId, "owner");
      const groupFile = (name: string) =>
        Effect.gen(function* () {
          const sent = yield* service.send(person, {
            ...send,
            clientMessageId: name,
            chatId: group,
            attachments: [yield* uploadPhoto(name)],
          });
          return sent.attachments![0]!.id;
        });
      const before = yield* groupFile("before.png");
      yield* joinGroup("files-zoya", memberId, "member");
      const after = yield* groupFile("after.png");
      assert.strictEqual(yield* read(memberSession, before), "refused");
      assert.strictEqual(yield* read(memberSession, after), "served");
      assert.strictEqual(yield* read(session, before), "served");
    }).pipe(Effect.provide(attachmentLayer)),
  );

  it.effect("a mention keeps the file's id alone, and each reader sees the file as they may", () =>
    Effect.gen(function* () {
      const { repo, service, identity, person, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const memberId = KinPersonId.make("zoya");
      yield* repo.insertPerson({
        orgId: person.orgId,
        personId: memberId,
        handle: "zoya",
        displayName: "Zoya",
        githubLogin: null,
        createdAt: timestamp,
      });
      yield* sql`UPDATE kin_people SET sees_docs = 1 WHERE person_id = ${memberId}`;
      const memberSession = {
        ...session,
        sessionId: AuthSessionId.make("member-session"),
        scopes: [AuthKinChatScope],
      };
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
        VALUES (${memberSession.sessionId}, ${person.orgId}, ${memberId}, 0)`;
      const members = yield* identity.resolve(memberSession);
      yield* sql`INSERT INTO kin_files (org_id, file_id, serial, kind, parent_id, name, name_key,
          disk_name, disk_key, audience, created_at, changed_at, changed_by_kind)
        VALUES (${person.orgId}, 'F-1', 1, 'folder', NULL, '', '', '', '', 'team', 0, 0, 'system'),
          (${person.orgId}, 'F-2', 2, 'folder', 'F-1', 'Company', 'company', 'Company', 'company', 'team', 0, 0, 'system'),
          (${person.orgId}, 'F-3', 3, 'folder', 'F-1', 'Money', 'money', 'Money', 'money', 'owners', 0, 0, 'system'),
          (${person.orgId}, 'F-4', 4, 'file', 'F-2', 'Brief.md', 'brief.md', 'Brief.md', 'brief.md', NULL, 0, 0, 'system'),
          (${person.orgId}, 'F-5', 5, 'file', 'F-3', 'Q1 layoffs.md', 'q1 layoffs.md', 'Q1 layoffs.md', 'q1 layoffs.md', NULL, 0, 0, 'system')`;
      const sent = yield* service.send(person, {
        chatId: chat.chatId,
        clientMessageId: "files",
        body: "",
        fileRefs: [{ id: "F-4" }, { id: "F-5" }],
        uploader: TEST_UPLOAD_OWNER,
      });
      // Stored as ids only: no name, no place, no bytes.
      assert.deepStrictEqual(
        yield* sql`SELECT file_refs_json AS refs FROM kin_messages WHERE message_id = ${sent.messageId}`,
        [{ refs: '[{"id":"F-4"},{"id":"F-5"}]' }],
      );
      const drawn = (reader: KinPersonId) =>
        withLinks(person.orgId, { _tag: "person", personId: reader }, [sent]).pipe(
          Effect.map((messages) => messages[0]!.files),
        );
      assert.deepStrictEqual(yield* drawn(person.personId), [
        { _tag: "open", id: "F-4", name: "Brief.md", path: "Company", kind: "file" },
        { _tag: "open", id: "F-5", name: "Q1 layoffs.md", path: "Money", kind: "file" },
      ]);
      assert.deepStrictEqual(yield* drawn(memberId), [
        { _tag: "open", id: "F-4", name: "Brief.md", path: "Company", kind: "file" },
        { _tag: "locked", id: "F-5" },
      ]);
      // A move shows live in every chip; an agent reads the ids, resolved later with its own reach.
      yield* sql`UPDATE kin_files SET parent_id = 'F-3' WHERE file_id = 'F-4'`;
      assert.deepStrictEqual((yield* drawn(memberId))?.[0], { _tag: "locked", id: "F-4" });
      const forAgent = yield* withLinks(
        person.orgId,
        { _tag: "agent", agentId: KinAgentId.make("lead") },
        [sent],
      );
      assert.deepStrictEqual(
        [forAgent[0]!.fileRefs, forAgent[0]!.files],
        [[{ id: "F-4" }, { id: "F-5" }], undefined],
      );
      // Nobody mentions a file they can't open; it reads the same as one that isn't there.
      const ownAgent = KinAgentId.make("zoya-lead");
      yield* repo.insertAgent({
        orgId: person.orgId,
        agentId: ownAgent,
        ownerPersonId: memberId,
        displayName: "Zoya lead",
        role: "lead",
        createdAt: timestamp,
      });
      const own = yield* service.createDirect(members, { orgId: person.orgId, agentId: ownAgent });
      for (const id of ["F-5", "F-999"])
        assert.deepStrictEqual(
          yield* service
            .send(members, {
              chatId: own.chatId,
              clientMessageId: `mention-${id}`,
              body: "Look",
              fileRefs: [{ id }],
              uploader: TEST_UPLOAD_OWNER,
            })
            .pipe(
              Effect.flip,
              Effect.map((error) => [
                error._tag,
                "reason" in error ? error.reason : undefined,
                error.message,
              ]),
            ),
          ["KinChatError", "not_found", "Avalon Flow couldn't find one of those files."],
        );
    }).pipe(Effect.provide(filesOnLayer)),
  );

  it.effect("a lead reads another person's direct chat only on a turn that person woke", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const mateId = KinPersonId.make("mate");
      yield* repo.insertPerson({
        orgId: person.orgId,
        personId: mateId,
        handle: "mate",
        displayName: "Mate",
        githubLogin: null,
        createdAt: timestamp,
      });
      const mate = { _tag: "person", orgId: person.orgId, personId: mateId } as const;
      const lead = { orgId: person.orgId, agentId };
      // Hers to start with no grant, unless the pair is restricted.
      const limit = (restricted: boolean) =>
        Reach.setLimit({
          orgId: person.orgId,
          by: person.personId,
          a: Reach.person(mateId),
          b: Reach.agent(agentId),
          restricted,
        });
      yield* limit(true);
      assert.include(yield* service.createDirect(mate, lead).pipe(Effect.flip), {
        reason: "not_allowed",
      });
      yield* limit(false);
      const theirs = yield* service.createDirect(mate, lead);
      // Someone besides the owner reads it from the start, so it is shared from its first seq.
      assert.deepStrictEqual(
        yield* sql`SELECT chat_id, shared_at IS NOT NULL AS shared, shared_from_seq FROM kin_chats
          WHERE chat_id IN (${theirs.chatId}, ${chat.chatId}) ORDER BY chat_id = ${chat.chatId}`,
        [
          { chat_id: theirs.chatId, shared: 1, shared_from_seq: 1 },
          { chat_id: chat.chatId, shared: 0, shared_from_seq: null },
        ],
      );
      const said = yield* service.send(mate, {
        chatId: theirs.chatId,
        body: "Between us",
        clientMessageId: "mate-1",
      });
      // The running turn answers the owner, who is not in that chat: it reads its own, not hers.
      assert.lengthOf(yield* service.read(agent, { chatId: chat.chatId }), 1);
      assert.include(yield* service.read(agent, { chatId: theirs.chatId }).pipe(Effect.flip), {
        reason: "not_found",
      });
      assert.include(
        yield* service
          .history(person, { chatId: theirs.chatId, beforeSeq: 99, limit: 10 })
          .pipe(Effect.flip),
        { reason: "not_found" },
      );
      // Her message wakes the lead: that turn reads her chat.
      yield* startAgentWakeup({ orgId: person.orgId, agentId, threadId, message: said });
      assert.deepStrictEqual(
        (yield* service.read(agent, { chatId: theirs.chatId })).map((message) => message.body),
        ["Between us"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("bound chat-only members can use their own chats but not the owner's chat", () =>
    Effect.gen(function* () {
      const { repo, service, identity, person, chat } = yield* seed();
      const memberId = KinPersonId.make("suraj");
      const memberSession = {
        ...session,
        sessionId: AuthSessionId.make("member-session"),
        scopes: [AuthKinChatScope],
      };
      yield* repo.insertPerson({
        orgId: person.orgId,
        personId: memberId,
        handle: "suraj",
        displayName: "Suraj",
        githubLogin: null,
        createdAt: timestamp,
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at) VALUES (${memberSession.sessionId}, ${person.orgId}, ${memberId}, 0)`;
      const members = yield* identity.resolve(memberSession);
      const me = members[0]!;
      const ownAgent = KinAgentId.make("suraj-lead");
      yield* repo.insertAgent({
        orgId: person.orgId,
        agentId: ownAgent,
        ownerPersonId: memberId,
        displayName: "Suraj lead",
        role: "lead",
        createdAt: timestamp,
      });
      const own = yield* service.createDirect(members, { orgId: person.orgId, agentId: ownAgent });
      const sent = yield* service.send(members, {
        chatId: own.chatId,
        body: "Hello",
        clientMessageId: "member-send",
      });
      assert.equal(sent.author._tag, "human");
      yield* service.history(members, { chatId: own.chatId, beforeSeq: 100, limit: 50 });
      yield* service.markRead(members, { chatId: own.chatId, seq: sent.seq });
      yield* service.mute(members, { chatId: own.chatId, muted: true });
      yield* service
        .subscribe(members, { chatId: own.chatId })
        .pipe(Stream.take(1), Stream.runDrain);
      yield* service.subscribeChats(members, {}).pipe(Stream.take(1), Stream.runDrain);
      assert.equal((yield* service.orgs(members)).me[0]!.personId, me.personId);
      // A teammate sees every agent but one restricted for them, unless they share a chat with it.
      const seen = Effect.map(service.orgs(members), (result) =>
        result.orgs[0]!.agents.map((agent) => agent.agentId),
      );
      assert.deepStrictEqual(yield* seen, [agentId, ownAgent]);
      yield* Reach.setLimit({
        orgId: person.orgId,
        by: person.personId,
        a: Reach.person(memberId),
        b: Reach.agent(agentId),
        restricted: true,
      });
      assert.deepStrictEqual(yield* seen, [ownAgent]);
      yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at)
        VALUES ('shared-group', ${person.orgId}, 'team_group', 0, ${timestamp})`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, agent_id, role, joined_at)
        VALUES ('suraj-in-group', ${person.orgId}, 'shared-group', 'person', ${memberId}, NULL, 'member', ${timestamp}),
          ('lead-in-group', ${person.orgId}, 'shared-group', 'agent', NULL, ${agentId}, 'member', ${timestamp})`;
      assert.deepStrictEqual(yield* seen, [agentId, ownAgent]);
      // Once the lead leaves that group, sharing it no longer shows the lead.
      yield* sql`UPDATE kin_chat_members SET left_at = ${timestamp} WHERE member_id = 'lead-in-group'`;
      assert.deepStrictEqual(yield* seen, [ownAgent]);
      assert.include(
        yield* service
          .history(members, { chatId: chat.chatId, beforeSeq: 100, limit: 50 })
          .pipe(Effect.flip),
        {
          reason: "not_found",
        },
      );
      assert.include(
        yield* service
          .send(members, { chatId: chat.chatId, body: "Hostile", clientMessageId: "hostile" })
          .pipe(Effect.flip),
        { reason: "not_found" },
      );
      assert.include(
        yield* service
          .subscribe(members, { chatId: chat.chatId })
          .pipe(Stream.runDrain, Effect.flip),
        { reason: "not_found" },
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "creates exactly two members, derives authors from identity, and deduplicates sends",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const retries = yield* Effect.all(
          Array.from({ length: 5 }, () =>
            service.createDirect(person, { orgId: person.orgId, agentId }),
          ),
          { concurrency: "unbounded" },
        );
        assert.isTrue(retries.every((row) => row.chatId === chat.chatId));
        const members = yield* repo.listMembers(chat);
        assert.strictEqual(members.length, 2);
        assert.deepStrictEqual(members.map((row) => row.role).sort(), ["member", "owner"]);
        const forged = yield* decodeSend({
          chatId: chat.chatId,
          clientMessageId: "first",
          body: "Hello",
          author: { _tag: "system" },
          authorRole: "owner",
          status: "posted",
        });
        const mixedPerson = { ...person, agentId };
        const first = yield* service.send(mixedPerson, forged);
        assert.strictEqual(first.author._tag, "human");
        assert.include(first.author, { personId: person.personId });
        assert.strictEqual(first.authorRole, "owner");
        assert.strictEqual(first.intent, null);
        assert.deepStrictEqual(yield* service.send(person, forged), first);
        for (const changed of [
          { body: "Changed retry" },
          { mentions: members.map((row) => row.memberId) },
          { replyTo: first.messageId },
        ])
          assert.include(yield* Effect.flip(service.send(person, { ...forged, ...changed })), {
            reason: "not_allowed",
          });
        const agentMember = members.find((row) => row.principal._tag === "agent");
        assert.isDefined(agentMember);
        const mixedAgent = { ...agent, personId: person.personId };
        const posted = yield* service.send(mixedAgent, {
          chatId: chat.chatId,
          clientMessageId: "first",
          body: "Evidence",
          intent: "answer",
        });
        assert.deepStrictEqual(posted.author, {
          _tag: "agent",
          agentId,
          ownerPersonId: person.personId,
          threadId,
          memberId: agentMember.memberId,
        });
        assert.include(
          yield* Effect.flip(
            service.send(agent, {
              chatId: chat.chatId,
              clientMessageId: "first",
              body: "Evidence",
              intent: "evidence",
            }),
          ),
          { reason: "not_allowed" },
        );
        assert.strictEqual(posted.authorRole, "member");
        assert.strictEqual(posted.seq, 3);
        const resumed = decodeThreadId("new-thread");
        yield* repo.registerAgentThread({
          orgId: agent.orgId,
          agentId,
          threadId: resumed,
          startedAt: timestamp,
          endedAt: null,
        });
        assert.include(
          yield* Effect.flip(
            service.send(
              { ...agent, threadId: resumed },
              { chatId: chat.chatId, clientMessageId: "first", body: "Retry", intent: "evidence" },
            ),
          ),
          { reason: "not_allowed" },
        );
        for (const operation of [
          service.send(agent, { chatId: chat.chatId, clientMessageId: "no-intent", body: "Hello" }),
          service.send(person, {
            chatId: chat.chatId,
            clientMessageId: "human-intent",
            body: "Hello",
            intent: "decision",
          }),
          service.send(person, { chatId: chat.chatId, clientMessageId: "blank", body: " " }),
        ])
          assert.include(yield* Effect.flip(operation), { reason: "invalid_state" });
        const { clientMessageId: _postedId, ...postedForPerson } = posted;
        assert.deepStrictEqual(
          (yield* service.history(person, { chatId: chat.chatId, beforeSeq: 4, limit: 1 }))
            .messages,
          [postedForPerson],
        );
        const widget = yield* service.createTaskCard({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          authorAgentId: agent.agentId,
          threadId: state.threadId!,
          title: state.title,
          model: state.model,
        });
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("end-service-wakeup"),
          threadId,
          runId: run.id,
        });
        assert.include(
          yield* service
            .upsertWidget(agent, {
              chatId: chat.chatId,
              widgetId: widget.widgetId,
              type: "task",
              state,
            })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
        yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE org_id = ${person.orgId} AND thread_id = ${threadId}`;
        assert.include(
          yield* service
            .upsertWidget(agent, {
              chatId: chat.chatId,
              widgetId: widget.widgetId,
              revision: widget.revision,
              type: "task",
              state,
            })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("an agent's question asked in words and on its card waits as the card alone", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed();
      const words = (clientMessageId: string) =>
        service.send(agent, {
          chatId: chat.chatId,
          body: "Shall I copy Dev on the reminder?",
          intent: "question",
          clientMessageId,
        });
      const open = () =>
        repo.listOpenWaiting(person).pipe(Effect.map((rows) => rows.map((row) => row.widgetId)));
      yield* words("before");
      assert.deepStrictEqual(yield* open(), [null]);
      const card = yield* service.ask(agent, {
        chatId: chat.chatId,
        clientMessageId: "card",
        question: "Copy Dev on the reminder?",
        options: [{ label: "Copy Dev" }, { label: "Just me" }],
      });
      assert.deepStrictEqual(yield* open(), [card.widgetId]);
      // Asked again in words while its card is open: still the card alone.
      yield* words("after");
      assert.deepStrictEqual(yield* open(), [card.widgetId]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "settles a choice card on its first tap and refuses stale, foreign and expired taps",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const ask = {
          chatId: chat.chatId,
          clientMessageId: "ask-1",
          question: "Ship today?",
          options: [
            { label: "Ship it", kind: "yes" as const },
            { label: "Wait", kind: "no" as const },
          ],
        };
        const card = yield* service.ask(agent, ask);
        assert.deepStrictEqual(card.awaiting, [person.personId]);
        // Writing something else in the chat leaves a card that still takes taps waiting.
        yield* service.send(person, {
          chatId: chat.chatId,
          body: "Later",
          clientMessageId: "typed",
        });
        assert.include(
          (yield* repo.listOpenWaiting(person)).map((item) => item.widgetId),
          card.widgetId,
        );
        assert.deepStrictEqual(yield* service.ask(agent, ask), card);
        const later = yield* service.ask(agent, { ...ask, clientMessageId: "ask-2" });
        // Outside a turn only Kin itself posts for the agent: a failed send's mail coming back.
        const { caller: _caller, wakeupId: _wakeupId, ...outsideTurn } = agent;
        const again = { ...ask, clientMessageId: "ask-again" };
        assert.include(yield* service.ask(outsideTurn, again).pipe(Effect.flip), {
          reason: "not_allowed",
        });
        assert.deepStrictEqual(
          (yield* service.ask({ ...outsideTurn, hostPosted: true }, again)).awaiting,
          [person.personId],
        );
        assert.include(
          yield* service
            .upsertWidget(agent, {
              chatId: chat.chatId,
              widgetId: card.widgetId,
              revision: 1,
              type: "choice",
              state: card.state,
            })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
        const tap = (clientActionId: string, revision = 1, widgetId = card.widgetId) => ({
          widgetId,
          revision,
          actionId: "choose",
          value: "option-1",
          clientActionId,
        });
        const deletion = yield* service.ask(agent, {
          ...ask,
          clientMessageId: "ask-delete",
          question: "Delete this event?",
          options: [
            { label: "Confirm", kind: "yes" },
            { label: "Cancel", kind: "no" },
          ],
          send: {
            action: "call",
            calendarDelete: true,
            service: "Google Calendar",
            from: "rhea@invented.example",
            account: "rhea@invented.example",
            to: [],
            cc: [],
            subject: "Delete this event",
            body: "Event: Juniper Cold Chain review",
            attachments: [],
            outcome: null,
          },
        });
        const actAsAgent = service.act as (
          caller: typeof agent | typeof person,
          request: ReturnType<typeof tap>,
        ) => ReturnType<typeof service.act>;
        assert.include(
          yield* actAsAgent(agent, tap("agent-tap", 1, deletion.widgetId)).pipe(Effect.flip),
          { reason: "not_found" },
        );
        assert.strictEqual(Option.getOrThrow(yield* repo.getWidget(deletion)).revision, 1);
        const outsider = { ...person, personId: decodeKinPersonId("outsider") };
        yield* repo.insertPerson({
          ...outsider,
          handle: "outsider",
          displayName: "Outsider",
          githubLogin: null,
          createdAt: timestamp,
        });
        assert.include(yield* service.act(outsider, tap("outsider")).pipe(Effect.flip), {
          reason: "not_found",
        });
        yield* repo.addMember({
          ...chat,
          memberId: decodeKinMemberId("late-member"),
          principal: { _tag: "person", personId: outsider.personId },
          role: "member",
          joinedAt: timestamp,
          leftAt: null,
          mutedUntil: null,
        });
        // Joined after the card was posted: it is not theirs to read, let alone answer.
        assert.include(yield* service.act(outsider, tap("member")).pipe(Effect.flip), {
          reason: "not_found",
        });
        assert.include(
          yield* service.act(person, { ...tap("bad"), value: "option-9" }).pipe(Effect.flip),
          { reason: "invalid_state" },
        );

        const message = yield* service.act(person, tap("tap-1"));
        assert.include(JSON.parse(message.body), { text: 'Chose "Ship it" on "Ship today?"' });
        assert.deepStrictEqual(yield* service.act(person, tap("tap-1")), message);
        const answered = Option.getOrThrow(yield* repo.getWidget(card));
        assert.strictEqual(answered.revision, 2);
        assert.deepStrictEqual(answered.awaiting, []);
        assert.include((answered.state as { answer: object }).answer, {
          optionId: "option-1",
          personId: person.personId,
          via: "tap",
        });
        assert.notInclude(
          (yield* repo.listOpenWaiting(person)).map((item) => item.widgetId),
          card.widgetId,
        );
        for (const stale of [tap("tap-2"), tap("tap-3", 2)])
          assert.include(yield* service.act(person, stale).pipe(Effect.flip), {
            reason: "widget_changed",
          });

        yield* TestClock.adjust("24 hours");
        assert.include(
          yield* service.act(person, tap("late", 1, later.widgetId)).pipe(Effect.flip),
          { reason: "widget_changed" },
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "posts a chart as the agent's own card once per retry, says how to fix a bad one, and never changes or takes a tap",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const input = {
          chatId: chat.chatId,
          clientMessageId: "chart-1",
          intent: "answer" as const,
          chart: "line" as const,
          title: "  Signups\nthis week ",
          unit: { kind: "count" as const },
          labels: ["Mon", "Tue", "Wed"],
          series: [{ name: "This week", values: [12, null, 0] }],
          comparison: { name: "Last week", values: [9, 14, -2] },
        };
        const card = yield* service.chart(agent, input);
        if ("figure" in card) return assert.fail("Expected a standalone chart");
        assert.include(card, { type: "chart", revision: 1 });
        assert.strictEqual(String(card.widgetId), `chart:${card.messageId}`);
        assert.deepStrictEqual(card.awaiting, []);
        assert.deepInclude(card.state, {
          title: "Signups this week",
          caption: null,
          labelType: "category",
        });
        assert.deepStrictEqual(yield* service.chart(agent, input), card);
        assert.deepStrictEqual(yield* repo.listOpenWaiting(person), []);

        // A scatter sends points in place of labels and series; x counts unless it says otherwise.
        const scatter = yield* service.chart(agent, {
          chatId: chat.chatId,
          clientMessageId: "chart-scatter",
          intent: "answer",
          chart: "scatter",
          title: "Spend against signups",
          unit: { kind: "count" },
          target: { name: " Goal ", value: 40 },
          scatter: {
            xName: " Ad  spend ",
            yName: "Signups",
            series: [{ name: "Campaigns", points: [{ x: 12, y: 40, label: " Diwali " }] }],
          },
        });
        if ("figure" in scatter) return assert.fail("Expected a standalone scatter");
        assert.deepInclude(scatter.state, {
          labels: [],
          series: [],
          target: { name: "Goal", value: 40 },
          scatter: {
            xName: "Ad spend",
            yName: "Signups",
            xUnit: { kind: "count" },
            series: [{ name: "Campaigns", points: [{ x: 12, y: 40, label: "Diwali" }] }],
          },
        });

        const refusal = (change: object) =>
          service
            .chart(agent, {
              ...input,
              clientMessageId: "chart-2",
              comparison: undefined,
              ...change,
            })
            .pipe(Effect.flip);
        for (const [change, fix] of [
          [
            {
              unit: { kind: "money", currency: "INR" },
              series: [{ name: "Spend", values: [1299.5, 1, 2] }],
            },
            "whole minor units",
          ],
          [{ unit: { kind: "money", currency: "ZZZ" } }, "not a currency code"],
          [{ labels: ["Mon", "Tue"] }, "one value per label"],
          [{ title: " " }, "needs a title"],
          [{ chart: "pie", series: [{ name: "Net", values: [5, -2, 3] }] }, 'use chart "bar"'],
          [{ chart: "scatter" }, "scatter: {xName"],
          [
            {
              chart: "scatter",
              labels: undefined,
              series: undefined,
              scatter: {
                xName: "Spend",
                yName: "Signups",
                xUnit: { kind: "money", currency: "ZZZ" },
                series: [{ name: "Campaigns", points: [{ x: 1, y: 2 }] }],
              },
            },
            "not a currency code",
          ],
        ] as const) {
          const refused = yield* refusal(change);
          assert.include(refused, { reason: "invalid_state" });
          assert.include(String(refused.message), fix);
        }

        assert.include(
          yield* service
            .upsertWidget(agent, {
              chatId: chat.chatId,
              widgetId: card.widgetId,
              revision: 1,
              type: "chart",
              state: card.state,
            })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
        assert.include(
          yield* service
            .act(person, {
              widgetId: card.widgetId,
              revision: 1,
              actionId: "open",
              clientActionId: "tap-chart",
            })
            .pipe(Effect.flip),
          { reason: "invalid_state" },
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps a visual's page as a file of its chat, once per retry, readable only as the chat is, and refuses a bad one with the fix",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const photo = (yield* service.send(person, {
          chatId: chat.chatId,
          body: "",
          clientMessageId: "photo",
          attachments: [yield* uploadPhoto("logo.png")],
          uploader: TEST_UPLOAD_OWNER,
        })).attachments![0]!.id;
        const input = {
          chatId: chat.chatId,
          clientMessageId: "visual-1",
          intent: "answer" as const,
          title: "  Signup\nfunnel ",
          html: `<h1>Funnel</h1><img src="kin-file:${photo}"><script>fetch("https://example.com")</script>`,
        };
        const card = yield* service.visual(agent, input);
        if ("figure" in card) return assert.fail("Expected a standalone visual");
        assert.include(card, { type: "visual", revision: 1 });
        assert.strictEqual(String(card.widgetId), `visual:${card.messageId}`);
        assert.deepStrictEqual(card.awaiting, []);
        const state = card.state as { attachmentId: string };
        assert.deepInclude(card.state, { title: "Signup funnel", height: 360 });
        assert.match(state.attachmentId, /^kin-chat-[0-9a-f-]+-html$/);
        // Stored as written: nothing in the page is judged, the frame it is served in seals it.
        const config = yield* ServerConfig.ServerConfig;
        const stored = NodePath.join(config.attachmentsDir, `${state.attachmentId}.html`);
        assert.strictEqual(NodeFS.readFileSync(stored, "utf8"), input.html);
        assert.deepStrictEqual(
          yield* sql`SELECT chat_id, message_id FROM kin_message_attachments WHERE attachment_id = ${state.attachmentId}`,
          [{ chat_id: chat.chatId, message_id: card.messageId }],
        );
        // A retry returns the same card and leaves no second file behind.
        assert.deepStrictEqual(yield* service.visual(agent, input), card);
        assert.lengthOf(
          (yield* storedFiles).filter((name) => name.endsWith(".html")),
          1,
        );
        assert.isTrue(yield* service.attachmentReadable(person, state.attachmentId));
        assert.deepStrictEqual(
          Option.getOrThrow(yield* service.visualSources(state.attachmentId)),
          {
            orgId: person.orgId,
            files: [{ attachmentId: photo, mimeType: "image/png" }],
          },
        );
        // A doc's page and image: the org's owner reads them, anyone else is refused, and the
        // page may show only that doc's files.
        yield* sql`INSERT INTO kin_doc_files (org_id, record_id, attachment_id, mime_type, page_sha256, created_at)
          VALUES (${person.orgId}, 'invented-doc', 'kin-chat-doc-page-html', 'text/html', 'sha', 0),
            (${person.orgId}, 'invented-doc', 'kin-chat-doc-image', 'image/png', NULL, 0),
            (${person.orgId}, 'other-doc', 'kin-chat-other-image', 'image/png', NULL, 0)`;
        assert.isTrue(yield* service.attachmentReadable(person, "kin-chat-doc-page-html"));
        const stranger = { ...person, personId: KinPersonId.make("invented-stranger") };
        assert.isFalse(yield* service.attachmentReadable(stranger, "kin-chat-doc-page-html"));
        assert.isFalse(yield* service.attachmentReadable(stranger, photo));
        // The company logo: its owner reads Kin's copy to show it; nobody else does.
        yield* sql`INSERT INTO kin_company_profile (org_id, profile_json, rev, updated_at, updated_by_kind, updated_by_id)
          VALUES (${person.orgId}, '{"logo":{"attachmentId":"kin-chat-logo-png"}}', 1, 0, 'person', ${person.personId})`;
        assert.isTrue(yield* service.attachmentReadable(person, "kin-chat-logo-png"));
        assert.isFalse(yield* service.attachmentReadable(stranger, "kin-chat-logo-png"));
        assert.isFalse(yield* service.attachmentReadable(person, "kin-chat-not-the-logo-png"));
        assert.deepStrictEqual(
          Option.getOrThrow(yield* service.visualSources("kin-chat-doc-page-html")),
          {
            orgId: person.orgId,
            files: [{ attachmentId: "kin-chat-doc-image", mimeType: "image/png" }],
          },
        );

        const refusal = (change: object) =>
          service
            .visual(agent, { ...input, clientMessageId: "visual-2", ...change })
            .pipe(Effect.flip);
        for (const [change, fix] of [
          [{ title: " " }, "needs a title"],
          [{ title: "x".repeat(121) }, "120 or fewer"],
          [{ html: "<button><strong>Confirm</strong></button>" }, "Avalon Flow shows those itself"],
          [{ html: "<input type=submit value=Pay>" }, "Avalon Flow shows those itself"],
          [{ html: "  " }, "page is empty"],
          [{ html: "x".repeat(5 * 1024 * 1024 + 1) }, "the limit is 5 MiB"],
          [{ html: '<img src="kin-file:kin-chat-not-here">' }, "is not a file in this chat"],
        ] as const) {
          const refused = yield* refusal(change);
          assert.include(refused, { reason: "invalid_state" });
          assert.include(String(refused.message), fix);
        }
        assert.lengthOf(
          (yield* storedFiles).filter((name) => name.endsWith(".html")),
          1,
        );

        assert.include(
          yield* service
            .upsertWidget(agent, {
              chatId: chat.chatId,
              widgetId: card.widgetId,
              revision: 1,
              type: "visual",
              state: card.state,
            })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
        assert.include(
          yield* service
            .act(person, {
              widgetId: card.widgetId,
              revision: 1,
              actionId: "open",
              clientActionId: "tap-visual",
            })
            .pipe(Effect.flip),
          { reason: "invalid_state" },
        );
        assert.deepStrictEqual(yield* repo.listOpenWaiting(person), []);
        // A turn that was shown something sensitive labels its visual, as it would a doc it wrote.
        const [turn] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_wakeups WHERE org_id = ${person.orgId} AND status = 'running'`;
        const inTurn = { ...agent, wakeupId: KinWakeupId.make(turn!.wakeupId) };
        const plain = yield* service.visual(inTurn, { ...input, clientMessageId: "visual-plain" });
        if (!("figure" in plain)) return assert.fail("Expected a staged visual");
        assert.match(plain.figure, /kin-figure:f_[A-Za-z0-9_-]{10}/);
        assert.notProperty(card.state, "sensitive");
        yield* sql`INSERT INTO kin_wakeup_sensitive_reads (org_id, wakeup_id, read_at)
          VALUES (${person.orgId}, ${turn!.wakeupId}, 0)`;
        const labelled = yield* service.visual(inTurn, {
          ...input,
          clientMessageId: "visual-sensitive",
        });
        if (!("figure" in labelled)) return assert.fail("Expected a staged visual");
        const reply = yield* service.send(inTurn, {
          chatId: chat.chatId,
          body: `Signups picked up.\n\n${labelled.figure}`,
          clientMessageId: "visual-reply",
          placeReplyFigures: true,
          intent: "answer",
        });
        assert.lengthOf(reply.embeds ?? [], 2);
        assert.deepInclude(reply.embeds?.[0], { _tag: "visual", sensitive: true });
        assert.notProperty(reply.embeds?.[1], "sensitive");
        assert.deepStrictEqual(
          yield* service.visual(inTurn, { ...input, clientMessageId: "visual-plain" }),
          plain,
        );
      }).pipe(Effect.provide(attachmentLayer)),
  );

  it.effect(
    "puts a picture on the turn's reply as an image with its doc's chip, once per retry, and posts one with no reply alone",
    () =>
      Effect.gen(function* () {
        const { service, agent, chat, person } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const [turn] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_wakeups WHERE org_id = ${person.orgId} AND status = 'running'`;
        const inTurn = { ...agent, wakeupId: KinWakeupId.make(turn!.wakeupId) };
        yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in, created_at)
          VALUES (${person.orgId}, 'docs', 'Docs', 'D', 1, 0)`;
        yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
            owner_id, sensitive, created_by_kind, origin_key, created_at, updated_at)
          VALUES (${person.orgId}, 'pic-doc', 'docs', 'D-1', 'Ambermill launch', 'agent', ${agentId},
            0, 'agent', 'picture:lead:1', 0, 0)`;
        for (const version of [1, 2])
          yield* sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body, title, kind,
              summary, operations_json, actor_kind, via, origin_key, created_at)
            VALUES (${person.orgId}, 'pic-doc', ${version}, '', 'Ambermill launch', 'created',
              'Picture', '[]', 'agent', 'lead', ${`kin-picture:${version}`}, 0)`;
        const image = (id: string) => ({
          type: "image" as const,
          id,
          name: "ambermill-launch.png",
          mimeType: "image/png",
          sizeBytes: 68,
        });
        const input = {
          chatId: chat.chatId,
          clientMessageId: "kin-picture:one",
          intent: "answer" as const,
          attachment: image("kin-chat-picture-1"),
          doc: { key: "D-1", version: 1 },
        };
        const first = { placed: "reply", attachmentId: "kin-chat-picture-1" };
        assert.deepStrictEqual(yield* service.picture(inTurn, input), first);
        // Before a batch is made: how many fit, the one on the reply already included.
        const batch = (count: number) => [
          "kin-picture:one",
          ...Array.from({ length: count }, (_, index) => `kin-picture:batch-${index}`),
        ];
        const room = (count: number) =>
          service.pictureRoom(inTurn, { chatId: chat.chatId, clientMessageIds: batch(count) });
        assert.deepStrictEqual([yield* room(3), yield* room(4)], [4, 4]);
        // A retry drew its image again; the first one is what the reply carries.
        assert.deepStrictEqual(
          yield* service.picture(inTurn, { ...input, attachment: image("kin-chat-picture-2") }),
          first,
        );
        const said = {
          chatId: chat.chatId,
          body: "Here is the launch post.",
          clientMessageId: "picture-reply",
          placeReplyFigures: true as const,
          intent: "answer" as const,
        };
        const reply = yield* service.send(inTurn, said);
        assert.deepStrictEqual(
          reply.attachments?.map((one) => one.id),
          ["kin-chat-picture-1"],
        );
        assert.deepStrictEqual(reply.refs, [
          {
            _tag: "doc",
            key: "D-1",
            version: 1,
            section: null,
            title: "Ambermill launch",
            sectionTitle: null,
          },
        ]);
        // The reply sent again is the same reply, the picture on it Kin's and not the retry's.
        assert.strictEqual((yield* service.send(inTurn, said)).messageId, reply.messageId);
        // Drawn after the turn's last word, it goes out on a message of its own at the turn's end.
        yield* service.picture(inTurn, {
          ...input,
          clientMessageId: "kin-picture:two",
          attachment: image("kin-chat-picture-3"),
          doc: { key: "D-1", version: 2 },
        });
        yield* service.settleFigures(inTurn, chat.chatId, "answer");
        // Outside a turn's reply there is no reply to wait for.
        assert.deepStrictEqual(
          yield* service.picture(agent, {
            ...input,
            clientMessageId: "kin-picture:three",
            attachment: image("kin-chat-picture-4"),
          }),
          { placed: "message", attachmentId: "kin-chat-picture-4" },
        );
        const posted = yield* sql<{ attachments: string; refs: string }>`SELECT
            attachments_json AS attachments, refs_json AS refs FROM kin_messages
          WHERE org_id = ${person.orgId} AND chat_id = ${chat.chatId} AND body = ''
            AND attachments_json IS NOT NULL ORDER BY seq`;
        assert.deepStrictEqual(
          posted.map((row) => [
            JSON.parse(row.attachments).map((one: { id: string }) => one.id),
            JSON.parse(row.refs).map((one: { version: number }) => one.version),
          ]),
          [
            [["kin-chat-picture-3"], [2]],
            [["kin-chat-picture-4"], [1]],
          ],
        );
      }).pipe(Effect.provide(attachmentLayer)),
  );

  it.effect(
    "lets only the owner choose where visuals load from, as bare hosts, and serves exactly that list",
    () =>
      Effect.gen(function* () {
        const { repo, person } = yield* seed();
        const hosts = yield* VisualHosts.KinVisualHosts;
        const orgId = person.orgId;
        assert.deepStrictEqual(yield* hosts.list([person], { orgId }), { orgId, hosts: [] });
        assert.deepStrictEqual(yield* hosts.served(orgId), []);
        assert.deepStrictEqual(
          yield* hosts.allow([person], { orgId, host: " https://Tiles.Example.com/v1/ " }),
          { orgId, hosts: ["tiles.example.com"] },
        );
        // Allowing a host twice keeps one row.
        yield* hosts.allow([person], { orgId, host: "tiles.example.com" });
        yield* hosts.allow([person], { orgId, host: "fonts.example.com" });
        assert.deepStrictEqual(yield* hosts.served(orgId), [
          "fonts.example.com",
          "tiles.example.com",
        ]);
        for (const host of ["*", "10.0.0.1", "localhost", "example.com; script-src *", "a.b:8443"])
          assert.include(yield* hosts.allow([person], { orgId, host }).pipe(Effect.flip), {
            reason: "invalid_state",
          });

        const teammate = { ...person, personId: decodeKinPersonId("teammate") };
        yield* repo.insertPerson({
          ...teammate,
          handle: "suraj",
          displayName: "Suraj",
          githubLogin: null,
          createdAt: timestamp,
        });
        for (const refused of [
          hosts.list([teammate], { orgId }),
          hosts.allow([teammate], { orgId, host: "evil.example.com" }),
          hosts.remove([teammate], { orgId, host: "tiles.example.com" }),
        ])
          assert.include(yield* refused.pipe(Effect.flip), { reason: "not_allowed" });
        // Someone outside the org learns nothing, not even that it exists.
        assert.include(yield* hosts.list([], { orgId }).pipe(Effect.flip), { reason: "not_found" });
        assert.deepStrictEqual(yield* hosts.served(orgId), [
          "fonts.example.com",
          "tiles.example.com",
        ]);

        assert.deepStrictEqual(
          yield* hosts.remove([person], { orgId, host: "Tiles.example.com" }),
          {
            orgId,
            hosts: ["fonts.example.com"],
          },
        );
        // A row that is not a bare host never reaches a policy, however it got there.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_visual_hosts (org_id, host, added_by, created_at)
          VALUES (${orgId}, ${"x.example.com; script-src *"}, ${person.personId}, 0)`;
        assert.deepStrictEqual(yield* hosts.served(orgId), ["fonts.example.com"]);
      }).pipe(Effect.provide(Layer.provideMerge(VisualHosts.layer, layer))),
  );

  it.effect(
    "takes reactions as replies: 👍 answers a yes/no card once, wakes on an answer to the lead's latest question or a 👎, one per person per message, refuses privileged cards",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const react = (messageId: KinMessageId, emoji: KinReactionEmoji, on = true) =>
          service.react(person, { messageId, emoji, on });
        const card = yield* service.ask(agent, {
          chatId: chat.chatId,
          clientMessageId: "ask-react",
          question: "Ship today?",
          options: [
            { label: "Ship it", kind: "yes" },
            { label: "Wait", kind: "no" },
          ],
        });
        const first = yield* react(card.messageId, "👍");
        // A retried reaction changes nothing.
        assert.deepStrictEqual(yield* react(card.messageId, "👍"), first);
        const answered = Option.getOrThrow(yield* repo.getWidget(card));
        assert.include((answered.state as { answer: object }).answer, {
          optionId: "option-1",
          via: "reaction",
          emoji: "👍",
        });
        assert.include(yield* react(card.messageId, "✅").pipe(Effect.flip), {
          reason: "widget_changed",
        });
        const tap = {
          widgetId: card.widgetId,
          revision: answered.revision,
          actionId: "choose",
          value: "option-2",
          clientActionId: "tap-after-reaction",
        };
        assert.include(yield* service.act(person, tap).pipe(Effect.flip), {
          reason: "widget_changed",
        });
        // A card tap wakes the lead through its widget_action message, so the reaction doesn't.
        const woke = () =>
          sql<{ messageId: string; emoji: string }>`SELECT message_id AS "messageId", emoji
            FROM kin_reactions WHERE org_id = ${person.orgId} AND woke_at IS NOT NULL
            ORDER BY woke_at, message_id`;
        assert.deepStrictEqual(yield* woke(), []);

        const older = yield* service.send(agent, {
          chatId: chat.chatId,
          clientMessageId: "lead-older",
          body: "Shall I merge it?",
          intent: "answer",
        });
        const latest = yield* service.send(agent, {
          chatId: chat.chatId,
          clientMessageId: "lead-latest",
          body: "Tag the release too?",
          intent: "question",
        });
        const mine = (messageId: KinMessageId, kind: "person" | "agent" = "person") =>
          sql<{ emoji: string }>`SELECT r.emoji FROM kin_reactions r
            JOIN kin_chat_members m ON m.org_id = r.org_id AND m.chat_id = r.chat_id
              AND m.member_id = r.member_id AND m.principal_kind = ${kind}
            WHERE r.org_id = ${person.orgId} AND r.message_id = ${messageId}
              AND r.removed_at IS NULL ORDER BY r.emoji`;
        // Feedback: a 👍 on an older message, and a 🎉 or ❤️ on the latest question, wake nothing.
        yield* react(older.messageId, "👍");
        yield* react(latest.messageId, "🎉");
        yield* react(latest.messageId, "❤️");
        assert.deepStrictEqual(yield* woke(), []);
        // A yes on the latest question replaces the ❤️.
        yield* react(latest.messageId, "👍");
        assert.deepStrictEqual(yield* mine(latest.messageId), [{ emoji: "👍" }]);
        assert.deepStrictEqual(yield* woke(), [{ messageId: latest.messageId, emoji: "👍" }]);
        assert.deepStrictEqual(
          yield* sql`SELECT 1 AS opened FROM kin_floor_runs
            WHERE org_id = ${person.orgId} AND opened_by = ${latest.messageId} AND state = 'open'`,
          [{ opened: 1 }],
        );
        // The same answer again, or a feeling in its place, wakes nothing more.
        const wakes = (messageId: KinMessageId) =>
          sql<{ emoji: string; answer: string | null; wakes: number }>`SELECT emoji, answer, wakes
            FROM kin_reaction_wakes WHERE org_id = ${person.orgId} AND message_id = ${messageId}
            ORDER BY message_id`;
        yield* react(latest.messageId, "✅");
        assert.deepStrictEqual(yield* mine(latest.messageId), [{ emoji: "✅" }]);
        yield* react(latest.messageId, "❤️");
        yield* react(latest.messageId, "👍");
        assert.deepStrictEqual(yield* wakes(latest.messageId), [
          { emoji: "👍", answer: "yes", wakes: 1 },
        ]);
        // Changing the answer wakes it again inside the cooldown: no, then yes, then the cap.
        yield* react(latest.messageId, "👎");
        assert.deepStrictEqual(yield* wakes(latest.messageId), [
          { emoji: "👎", answer: "no", wakes: 2 },
        ]);
        yield* react(latest.messageId, "👍");
        yield* react(latest.messageId, "👎");
        assert.deepStrictEqual(yield* wakes(latest.messageId), [
          { emoji: "👍", answer: "yes", wakes: 3 },
        ]);
        assert.deepStrictEqual(yield* woke(), [
          { messageId: latest.messageId, emoji: "👍" },
          { messageId: latest.messageId, emoji: "👎" },
        ]);
        yield* react(latest.messageId, "✅");
        yield* react(latest.messageId, "✅", false);
        assert.deepStrictEqual(yield* mine(latest.messageId), []);
        // Past the cap, a yes is feedback.
        yield* react(latest.messageId, "✅");
        assert.strictEqual((yield* wakes(latest.messageId))[0]!.wakes, 3);
        yield* TestClock.adjust("30 seconds");
        // A 👎 on an ordinary lead message asks what was wrong, once.
        const plain = yield* service.send(agent, {
          chatId: chat.chatId,
          clientMessageId: "lead-plain",
          body: "Release notes are posted.",
          intent: "answer",
        });
        yield* react(plain.messageId, "❤️");
        assert.lengthOf(yield* woke(), 2);
        yield* react(plain.messageId, "👎");
        assert.deepStrictEqual(yield* mine(plain.messageId), [{ emoji: "👎" }]);
        assert.deepStrictEqual((yield* woke()).at(-1), { messageId: plain.messageId, emoji: "👎" });
        yield* TestClock.adjust("30 seconds");
        yield* react(plain.messageId, "👎", false);
        yield* react(plain.messageId, "👎");
        assert.lengthOf(yield* woke(), 3);
        // The lead's own kin_react follows the same rule.
        yield* service.react(agent, { messageId: older.messageId, emoji: "👍", on: true });
        yield* service.react(agent, { messageId: older.messageId, emoji: "🎉", on: true });
        assert.deepStrictEqual(yield* mine(older.messageId, "agent"), [{ emoji: "🎉" }]);
        assert.deepStrictEqual(yield* mine(older.messageId), [{ emoji: "👍" }]);
        // A 👎 on an older message still asks what was wrong.
        yield* TestClock.adjust("30 seconds");
        yield* react(older.messageId, "👎");
        assert.deepStrictEqual((yield* woke()).at(-1), { messageId: older.messageId, emoji: "👎" });
        const history = yield* service.history(person, {
          chatId: chat.chatId,
          beforeSeq: plain.seq + 1,
          limit: 10,
        });
        assert.deepStrictEqual(
          history.reactions
            ?.filter((reaction) => reaction.messageId === latest.messageId)
            .map((reaction) => reaction.emoji),
          ["✅"],
        );

        // Approval and other privileged cards refuse; so do non-members and unknown emoji.
        const notice = yield* service.notice({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          messageId: KinMessageId.make("approval-anchor"),
          body: "Approve the merge?",
        });
        yield* repo.insertWidget({
          audience: "chat",
          ...card,
          widgetId: KinWidgetId.make("approval-card"),
          messageId: notice.message.messageId,
          type: "approval",
          state: {},
        });
        assert.include(yield* react(notice.message.messageId, "👍").pipe(Effect.flip), {
          reason: "not_allowed",
        });
        const outsider = { ...person, personId: decodeKinPersonId("reaction-outsider") };
        yield* repo.insertPerson({
          ...outsider,
          handle: "reaction-outsider",
          displayName: "Outsider",
          githubLogin: null,
          createdAt: timestamp,
        });
        assert.include(
          yield* service
            .react(outsider, { messageId: latest.messageId, emoji: "👍", on: true })
            .pipe(Effect.flip),
          { reason: "not_found" },
        );
        assert.include(
          yield* service
            .react(person, {
              messageId: latest.messageId,
              emoji: "🦄" as "👍",
              on: true,
            })
            .pipe(Effect.flip),
          { reason: "invalid_state" },
        );
        // kin_react pins the message to its wake-up's chat.
        assert.include(
          yield* service
            .react(agent, {
              messageId: latest.messageId,
              emoji: "👍",
              on: true,
              chatId: decodeKinChatId("other-chat"),
            })
            .pipe(Effect.flip),
          { reason: "not_found" },
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a thumbs-up on a billing sender card wakes nothing", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed(false, {
        owner: "Rhea",
        agent: "Finance",
      });
      const sql = yield* SqlClient.SqlClient;
      const hub = yield* Hub.KinChatHub;
      const drained = yield* Deferred.make<void>();
      const marker = KinMessageId.make("reaction-queue-drained");
      yield* Layer.build(
        ChatWake.layer.pipe(
          Layer.provide(
            Layer.succeed(Hub.KinChatHub, {
              ...hub,
              subscribeAll: hub.subscribeAll.pipe(
                Effect.map(
                  Stream.tap((event) =>
                    event.type === "message.posted" && event.message.messageId === marker
                      ? Deferred.succeed(drained, undefined)
                      : Effect.void,
                  ),
                ),
              ),
            }),
          ),
          Layer.provide(KinEventQueue.layer),
        ),
      );
      const events = yield* Stream.toQueue(
        (yield* hub.subscribeForViewer(person, chat.chatId)).pipe(
          Stream.filter((event) => event.type === "reaction.updated"),
        ),
        { capacity: "unbounded" },
      );
      const react = (messageId: KinMessageId, emoji: KinReactionEmoji) =>
        service.react(person, { messageId, emoji, on: true });
      const plain = yield* service.send(agent, {
        chatId: chat.chatId,
        clientMessageId: "invoice-sent",
        body: "Done: INV-12 is sent to Tidewater Freight.",
        intent: "answer",
      });
      const reaction = yield* react(plain.messageId, "👍");
      assert.deepInclude(yield* Queue.take(events), { reaction, woke: false });
      const history = yield* service.history(person, {
        chatId: chat.chatId,
        beforeSeq: plain.seq + 1,
        limit: 10,
      });
      assert.deepStrictEqual(history.reactions, [reaction]);

      const question = yield* service.send(agent, {
        chatId: chat.chatId,
        clientMessageId: "send-receipt",
        body: "Send the receipt to Tidewater Freight?",
        intent: "question",
      });
      assert.isTrue(
        (yield* repo.listOpenWaiting(person)).some((item) => item.messageId === question.messageId),
      );
      yield* react(question.messageId, "👍");

      yield* TestClock.adjust("30 seconds");
      const card = yield* service.ask(agent, {
        chatId: chat.chatId,
        clientMessageId: "receipt-delivery",
        question: "How should Tidewater Freight receive the receipt?",
        options: [{ label: "Email" }, { label: "Post" }, { label: "Hold" }],
      });
      const cardWaiting = (yield* repo.listOpenWaiting(person)).find(
        (item) => item.messageId === card.messageId,
      );
      assert.isDefined(cardWaiting);
      yield* service.resolveWaiting(agent, {
        waitingId: cardWaiting.waitingId,
        resolution: "done",
      });
      yield* react(card.messageId, "👍");

      yield* TestClock.adjust("30 seconds");
      yield* react(plain.messageId, "👎");
      yield* TestClock.adjust("30 seconds");
      const latest = yield* service.send(agent, {
        chatId: chat.chatId,
        clientMessageId: "receipt-recorded",
        body: "The receipt is recorded.",
        intent: "answer",
      });
      yield* react(latest.messageId, "❌");

      yield* TestClock.adjust("30 seconds");
      const [wake] = yield* sql<{ wakeupId: KinWakeupId }>`
        SELECT wakeup_id AS "wakeupId" FROM kin_wakeups
        WHERE org_id = ${agent.orgId} AND agent_id = ${agent.agentId} AND status = 'running'`;
      const billing = yield* service.ask(
        { ...agent, wakeupId: wake!.wakeupId, hostPosted: true },
        {
          chatId: chat.chatId,
          clientMessageId: "kin-bill-sender:bills@inkspot.example",
          question: "Read bills from bills@inkspot.example?",
          options: [{ label: "Approve" }, { label: "Decline" }],
          silent: true,
        },
      );
      const billingReaction = yield* react(billing.messageId, "👍");
      assert.deepInclude(
        (yield* service.history(person, { chatId: chat.chatId, beforeSeq: 100, limit: 10 }))
          .reactions ?? [],
        billingReaction,
      );
      yield* TestClock.adjust("30 seconds");
      const quoted = yield* service.send(agent, {
        chatId: chat.chatId,
        clientMessageId: "billing-sender-quoted",
        body: "For Inkspot Cloud, the billing sender is bills@inkspot.example.",
        intent: "answer",
        replyTo: billing.messageId,
      });
      yield* react(quoted.messageId, "👎");

      yield* hub.publish({
        type: "message.posted",
        orgId: person.orgId,
        message: { ...latest, messageId: marker, author: { _tag: "system" }, kind: "system" },
      });
      yield* Deferred.await(drained);
      assert.deepStrictEqual(
        yield* sql`SELECT json_extract(json, '$.messageId') AS "messageId",
              json_extract(json, '$.emoji') AS emoji
            FROM kin_events WHERE org_id = ${person.orgId} AND agent_id = ${agent.agentId}
              AND tag = 'chat.reaction'
            ORDER BY received_at, event_id`,
        [
          { messageId: question.messageId, emoji: "👍" },
          { messageId: card.messageId, emoji: "👍" },
          { messageId: plain.messageId, emoji: "👎" },
          { messageId: latest.messageId, emoji: "❌" },
          { messageId: quoted.messageId, emoji: "👎" },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a thumbs-down on the lead's own line Kin delivered later still wakes it", () =>
    Effect.gen(function* () {
      const { service, person, agent, chat } = yield* seed(false, {
        owner: "Rhea",
        agent: "Finance",
      });
      const sql = yield* SqlClient.SqlClient;
      const hub = yield* Hub.KinChatHub;
      const drained = yield* Deferred.make<void>();
      const marker = KinMessageId.make("held-reaction-drained");
      yield* Layer.build(
        ChatWake.layer.pipe(
          Layer.provide(
            Layer.succeed(Hub.KinChatHub, {
              ...hub,
              subscribeAll: hub.subscribeAll.pipe(
                Effect.map(
                  Stream.tap((event) =>
                    event.type === "message.posted" && event.message.messageId === marker
                      ? Deferred.succeed(drained, undefined)
                      : Effect.void,
                  ),
                ),
              ),
            }),
          ),
          Layer.provide(KinEventQueue.layer),
        ),
      );
      yield* sql`UPDATE kin_leads SET thread_id = ${agent.threadId}
        WHERE org_id = ${person.orgId} AND agent_id = ${agent.agentId}`;
      const { message: held } = yield* service.notice({
        orgId: person.orgId,
        chatId: chat.chatId,
        messageId: KinMessageId.make("kin-held:hold-1"),
        audience: "chat",
        body: "The Tidewater Freight invoice is ready to send.",
        from: agent.agentId,
      });
      assert.strictEqual(held.author._tag, "agent");
      yield* service.react(person, { messageId: held.messageId, emoji: "👎", on: true });
      yield* hub.publish({
        type: "message.posted",
        orgId: person.orgId,
        message: { ...held, messageId: marker, author: { _tag: "system" }, kind: "system" },
      });
      yield* Deferred.await(drained);
      assert.deepStrictEqual(
        yield* sql`SELECT json_extract(json, '$.messageId') AS "messageId"
            FROM kin_events WHERE org_id = ${person.orgId} AND agent_id = ${agent.agentId}
              AND tag = 'chat.reaction'`,
        [{ messageId: held.messageId }],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "takes a withdrawn yes as a changed answer, once, and only on the message a reaction last woke the lead for",
    () =>
      Effect.gen(function* () {
        const { service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const react = (messageId: KinMessageId, emoji: KinReactionEmoji, on = true) =>
          service.react(person, { messageId, emoji, on });
        const wakes = () =>
          sql<{ messageId: string; emoji: string; answer: string | null; wakes: number }>`
            SELECT message_id AS "messageId", emoji, answer, wakes FROM kin_reaction_wakes
            WHERE org_id = ${person.orgId} ORDER BY woke_at, message_id`;
        const offer = yield* service.send(agent, {
          chatId: chat.chatId,
          clientMessageId: "lead-offer",
          body: "Tag the release too?",
          intent: "question",
        });
        yield* react(offer.messageId, "👍");
        yield* react(offer.messageId, "👍", false);
        assert.deepStrictEqual(yield* wakes(), [
          { messageId: offer.messageId, emoji: "👍", answer: null, wakes: 2 },
        ]);
        // Nothing is left to withdraw, so a 👍 back is a yes again; removing a feeling is nothing.
        yield* react(offer.messageId, "❤️");
        yield* react(offer.messageId, "❤️", false);
        assert.lengthOf(yield* wakes(), 1);
        assert.strictEqual((yield* wakes())[0]!.wakes, 2);
        // Once another message woke the lead, the first one's reactions are feedback again.
        const next = yield* service.send(agent, {
          chatId: chat.chatId,
          clientMessageId: "lead-next",
          body: "Release notes are posted.",
          intent: "answer",
        });
        yield* TestClock.adjust("30 seconds");
        yield* react(next.messageId, "👎");
        yield* react(offer.messageId, "👍");
        assert.deepStrictEqual(yield* wakes(), [
          { messageId: offer.messageId, emoji: "👍", answer: null, wakes: 2 },
          { messageId: next.messageId, emoji: "👎", answer: "no", wakes: 1 },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("hides foreign org ids on every method and checks active membership and roles", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed();
      const widget = yield* service.createTaskCard({
        audience: "chat",
        orgId: person.orgId,
        chatId: chat.chatId,
        authorAgentId: agent.agentId,
        threadId: state.threadId!,
        title: state.title,
        model: state.model,
      });
      yield* service.addWaiting(agent, {
        chatId: chat.chatId,
        personId: person.personId,
        messageId: widget.messageId,
        widgetId: widget.widgetId,
        reason: "question",
      });
      const [waiting] = yield* repo.listOpenWaiting(person);
      assert.isDefined(waiting);
      const foreign = {
        _tag: "person",
        orgId: decodeKinOrgId("other-org"),
        personId: decodeKinPersonId("other-person"),
      } as const;
      yield* repo.insertOrg({ orgId: foreign.orgId, name: "Other", createdAt: timestamp });
      yield* repo.insertPerson({
        ...foreign,
        handle: "other",
        displayName: "Other",
        githubLogin: null,
        createdAt: timestamp,
      });
      for (const operation of [
        service.createDirect(foreign, { orgId: person.orgId, agentId }),
        service.send(foreign, { chatId: chat.chatId, body: "Hidden", clientMessageId: "foreign" }),
        service.history(foreign, { chatId: chat.chatId, beforeSeq: 99, limit: 100 }),
        service.markRead(foreign, { chatId: chat.chatId, seq: 1 }),
        service.mute(foreign, { chatId: chat.chatId, muted: true }),
        service.pin(foreign, { chatId: chat.chatId, pinned: true }),
        service.upsertWidget(foreign, {
          chatId: chat.chatId,
          widgetId: widget.widgetId,
          revision: 1,
          type: "task",
          state,
        }),
        service.act(foreign, {
          widgetId: widget.widgetId,
          revision: 1,
          actionId: "done",
          clientActionId: "foreign",
        }),
        service.addWaiting(foreign, {
          chatId: chat.chatId,
          personId: person.personId,
          messageId: null,
          widgetId: null,
          reason: "question",
        }),
        service.resolveWaiting(foreign, { waitingId: waiting.waitingId, resolution: "answered" }),
      ])
        assert.include(yield* Effect.flip(operation), { reason: "not_found" });
      const outsider = { ...person, personId: decodeKinPersonId("outsider") };
      yield* repo.insertPerson({
        ...outsider,
        handle: "outsider",
        displayName: "Outsider",
        githubLogin: null,
        createdAt: timestamp,
      });
      assert.include(
        yield* Effect.flip(
          service.history(outsider, { chatId: chat.chatId, beforeSeq: 99, limit: 100 }),
        ),
        { reason: "not_found" },
      );
      const guest = yield* repo.addMember({
        ...chat,
        memberId: decodeKinMemberId("guest-member"),
        principal: { _tag: "person", personId: outsider.personId },
        role: "guest",
        joinedAt: timestamp,
        leftAt: null,
        mutedUntil: null,
      });
      for (const operation of [
        service
          .send(outsider, { chatId: chat.chatId, body: "Guest", clientMessageId: "guest" })
          .pipe(Effect.asVoid),
        service
          .act(outsider, {
            widgetId: widget.widgetId,
            revision: 1,
            actionId: "done",
            clientActionId: "guest",
          })
          .pipe(Effect.asVoid),
        service
          .upsertWidget(outsider, { chatId: chat.chatId, type: "task", state })
          .pipe(Effect.asVoid),
      ])
        assert.include(yield* Effect.flip(operation), { reason: "not_allowed" });
      const guestWaiting = yield* service.addWaiting(person, {
        chatId: chat.chatId,
        personId: outsider.personId,
        messageId: null,
        widgetId: null,
        reason: "mention",
      });
      assert.include(
        yield* Effect.flip(
          service.resolveWaiting(outsider, {
            waitingId: guestWaiting.waitingId,
            resolution: "done",
          }),
        ),
        { reason: "not_allowed" },
      );
      yield* service.markRead(outsider, { chatId: chat.chatId, seq: 1 });
      yield* repo.leaveChat({ ...guest, leftAt: timestamp });
      assert.include(
        yield* Effect.flip(service.markRead(outsider, { chatId: chat.chatId, seq: 1 })),
        { reason: "not_found" },
      );
      assert.strictEqual(
        Option.getOrThrow(yield* repo.getWaiting(guestWaiting)).resolution,
        "cancelled",
      );
      const rejoined = yield* repo.addMember({ ...guest, role: "member" });
      assert.strictEqual(rejoined.role, "member");
      yield* service.send(outsider, {
        chatId: chat.chatId,
        body: "Rejoined",
        clientMessageId: "rejoined",
      });
      yield* service.markRead(outsider, { chatId: chat.chatId, seq: 1 });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE kin_chat_members SET muted_until = '2099-01-01T00:00:00.000Z' WHERE org_id = ${person.orgId} AND agent_id = ${agentId}`;
      assert.include(
        yield* Effect.flip(
          service.send(agent, {
            chatId: chat.chatId,
            body: "Muted",
            clientMessageId: "muted",
            intent: "answer",
          }),
        ),
        { reason: "not_allowed" },
      );
      yield* sql`UPDATE kin_chat_members SET muted_until = NULL WHERE org_id = ${person.orgId} AND agent_id = ${agentId}`;
      yield* repo.endAgentThread({ orgId: agent.orgId, threadId, endedAt: timestamp });
      assert.include(
        yield* Effect.flip(
          service.send(agent, {
            chatId: chat.chatId,
            body: "Ended",
            clientMessageId: "ended",
            intent: "answer",
          }),
        ),
        { reason: "not_allowed" },
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates trusted cards idempotently and enforces ownership and server fields", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed();
      for (const caller of [agent, person])
        assert.include(
          yield* service
            .upsertWidget(caller, { chatId: chat.chatId, type: "task", state })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
      const input = {
        orgId: person.orgId,
        chatId: chat.chatId,
        authorAgentId: agent.agentId,
        threadId: state.threadId!,
        title: state.title,
        model: state.model,
      };
      for (const patch of [
        { orgId: KinOrgId.make("foreign") },
        { threadId: ThreadId.make("missing") },
        { chatId: KinChatId.make("missing") },
        { authorAgentId: KinAgentId.make("missing") },
      ])
        assert.include(
          yield* service.createTaskCard({ audience: "chat", ...input, ...patch }).pipe(Effect.flip),
          {
            reason: "not_found",
          },
        );
      const widget = yield* service.createTaskCard({ ...input, audience: "chat" });
      assert.deepStrictEqual(yield* service.createTaskCard({ ...input, audience: "chat" }), widget);
      assert.include(
        yield* service
          .createTaskCard({ audience: "chat", ...input, title: "Changed" })
          .pipe(Effect.flip),
        { reason: "not_allowed" },
      );
      assert.strictEqual(
        (yield* repo.history({ ...chat, beforeSeq: 99, limit: 100 })).messages.length,
        2,
      );
      const anchor = Option.getOrThrow(yield* repo.getMessage(widget));
      assert.include(anchor.author, { _tag: "agent", agentId: agent.agentId });
      for (const input of [
        { type: "approval", state },
        { type: "unknown", state },
        { type: "task", state: {}, widgetId: widget.widgetId, revision: 1 },
      ])
        assert.include(
          yield* service.upsertWidget(agent, { chatId: chat.chatId, ...input }).pipe(Effect.flip),
          { reason: input.type === "approval" ? "use_approvals" : "invalid_state" },
        );
      const otherId = KinAgentId.make("other");
      const otherThread = ThreadId.make("other-thread");
      yield* repo.insertAgent({
        ...person,
        agentId: otherId,
        ownerPersonId: person.personId,
        displayName: "Other",
        role: "lead",
        createdAt: timestamp,
      });
      const identity = yield* Identity.KinIdentity.pipe(Effect.provide(identityLayer));
      yield* identity.registerAgentThread({ ...person, agentId: otherId, threadId: otherThread });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id) VALUES (${otherId}, ${person.orgId}, 'Other', 0, '{}', '[]', ${chat.chatId})`;
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE org_id = ${person.orgId} AND thread_id = ${threadId}`;
      const otherRun = yield* startWakeupRun(otherThread, "other-wakeup");
      yield* sql`INSERT INTO kin_wakeups (wakeup_id, org_id, agent_id, thread_id, run_id, model, started_at, status, event_ids) VALUES ('other-wakeup', ${person.orgId}, ${otherId}, ${otherThread}, ${otherRun.id}, 'test', 0, 'running', '[]')`;
      const other = yield* identity.resolveAgent({
        ...caller,
        thread: { ...caller.thread!, threadId: otherThread },
      });
      yield* repo.addMember({
        ...chat,
        memberId: KinMemberId.make("other-member"),
        principal: { _tag: "agent", agentId: otherId },
        role: "member",
        joinedAt: timestamp,
        leftAt: null,
        mutedUntil: null,
      });
      assert.include(
        yield* service
          .upsertWidget(other, {
            chatId: chat.chatId,
            widgetId: widget.widgetId,
            revision: widget.revision,
            type: "task",
            state: widget.state,
            closed: true,
          })
          .pipe(Effect.flip),
        { reason: "not_allowed" },
      );
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE wakeup_id = 'other-wakeup'`;
      yield* sql`UPDATE kin_wakeups SET status = 'running' WHERE org_id = ${person.orgId} AND thread_id = ${threadId}`;
      const updated = yield* service.upsertWidget(agent, {
        chatId: chat.chatId,
        widgetId: widget.widgetId,
        revision: 1,
        type: "task",
        state: { ...state, status: "done", lastError: "invented", failure: "signed_out" },
        awaiting: [person.personId],
      });
      assert.strictEqual(
        (yield* decodeTask(updated.state)).status,
        (yield* decodeTask(widget.state)).status,
      );
      assert.isNull((yield* decodeTask(updated.state)).lastError);
      assert.notStrictEqual((yield* decodeTask(updated.state)).failure, "signed_out");
      const actionInput = {
        widgetId: widget.widgetId,
        revision: updated.revision,
        actionId: "done",
        clientActionId: "action",
        value: { checked: true },
      };
      assert.include(
        yield* service.act(person, { ...actionInput, revision: 99 }).pipe(Effect.flip),
        { reason: "widget_changed" },
      );
      const baseClock = yield* Clock.Clock;
      const host = { ...baseClock, currentTimeMillis: Effect.succeed(0) };
      yield* TestClock.adjust("3 days");
      const action = yield* service.act(person, actionInput);
      const followup = yield* service
        .send(person, {
          chatId: chat.chatId,
          body: "Is this done?",
          clientMessageId: "after-tap",
        })
        .pipe(Effect.provideService(Clock.Clock, host));
      assert.strictEqual(followup.createdAt, action.createdAt);
      const reply = yield* service.send(agent, {
        chatId: chat.chatId,
        body: "Yes, it is done.",
        clientMessageId: "after-tap-reply",
        intent: "answer",
      });
      assert.strictEqual(reply.createdAt, followup.createdAt);
      assert.strictEqual(action.kind, "widget_action");
      assert.deepStrictEqual(yield* service.act(person, actionInput), action);
      assert.include(
        yield* service.act(person, { ...actionInput, actionId: "changed" }).pipe(Effect.flip),
        { reason: "not_allowed" },
      );
      assert.deepStrictEqual(yield* repo.listOpenWaiting(person), []);
      for (const patch of [
        {},
        { revision: updated.revision, replyTo: anchor.messageId },
        { revision: updated.revision, state: { ...state, threadId: "foreign" } },
      ])
        assert.include(
          yield* service
            .upsertWidget(agent, {
              chatId: chat.chatId,
              widgetId: widget.widgetId,
              type: "task",
              state,
              ...patch,
            })
            .pipe(Effect.flip),
          { reason: "invalid_state" },
        );
      const closed = yield* service.upsertWidget(agent, {
        chatId: chat.chatId,
        widgetId: widget.widgetId,
        revision: updated.revision,
        type: "task",
        state,
        closed: true,
      });
      assert.isNotNull(closed.closedAt);
      assert.deepStrictEqual(yield* service.createTaskCard({ ...input, audience: "chat" }), closed);
      const reopened = yield* service.upsertWidget(agent, {
        chatId: chat.chatId,
        widgetId: widget.widgetId,
        revision: closed.revision,
        type: "task",
        state: { ...state, title: "Edited" },
        closed: false,
      });
      assert.isNull(reopened.closedAt);
      assert.deepStrictEqual(
        yield* service.createTaskCard({ ...input, audience: "chat" }),
        reopened,
      );
      assert.include(
        yield* service
          .upsertWidget(agent, {
            chatId: chat.chatId,
            widgetId: widget.widgetId,
            revision: closed.revision,
            type: "task",
            state,
          })
          .pipe(Effect.flip),
        { reason: "widget_changed" },
      );
      yield* sql`UPDATE kin_wakeups SET status = 'completed' WHERE org_id = ${person.orgId} AND thread_id = ${threadId}`;
      const serverThread = ThreadId.make("server-only");
      yield* startWakeupRun(serverThread, "server-only");
      assert.strictEqual(
        (yield* service.createTaskCard({ audience: "chat", ...input, threadId: serverThread }))
          .revision,
        1,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "publishes question waiting and reply resolution, rolls back atomically, and keeps read state monotonic",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed(true);
        const hub = yield* Hub.KinChatHub;
        const events = yield* Stream.toQueue(yield* hub.subscribeForViewer(person), {
          capacity: "unbounded",
        });
        const sql = yield* SqlClient.SqlClient;
        const input = {
          chatId: chat.chatId,
          body: "Ready?",
          intent: "question",
          clientMessageId: "question",
        } as const;
        yield* sql
          .withTransaction(service.send(agent, input).pipe(Effect.andThen(Effect.fail("rollback"))))
          .pipe(Effect.flip);
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));
        assert.deepStrictEqual(yield* repo.listOpenWaiting(person), []);
        const question = yield* service.send(agent, input);
        assert.strictEqual(question.seq, 1);
        assert.strictEqual((yield* Queue.take(events)).type, "message.posted");
        assert.strictEqual((yield* Queue.take(events)).type, "waiting.updated");
        assert.strictEqual((yield* repo.listOpenWaiting(person)).length, 1);
        assert.deepStrictEqual(yield* service.send(agent, input), question);
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));
        const member = (yield* repo.listMembersByPerson(person))[0];
        assert.isDefined(member);
        // Opening the chat sees it (the unread count goes), and answers nothing.
        yield* service.markRead(person, { chatId: chat.chatId, seq: 999 });
        assert.include(yield* Queue.take(events), { type: "read.updated", seq: 1 });
        assert.deepInclude(Option.getOrThrow(yield* repo.getReadState(member)), {
          lastReadSeq: 1,
          answeredSeq: 0,
        });
        assert.strictEqual(yield* repo.unreadCount(member), 0);
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));
        yield* service.send(person, { chatId: chat.chatId, body: "Yes", clientMessageId: "reply" });
        assert.strictEqual((yield* Queue.take(events)).type, "message.posted");
        const resolved = yield* Queue.take(events);
        assert.strictEqual(resolved.type, "waiting.updated");
        if (resolved.type === "waiting.updated")
          assert.strictEqual(resolved.item.resolution, "answered");
        assert.deepStrictEqual(yield* repo.listOpenWaiting(person), []);
        // Their reply answers, and sees, everything up to it.
        assert.include(yield* Queue.take(events), { type: "read.updated", seq: 2 });
        assert.deepInclude(Option.getOrThrow(yield* repo.getReadState(member)), {
          lastReadSeq: 2,
          answeredSeq: 2,
        });
        assert.strictEqual(yield* repo.unreadCount(member), 0);
        yield* service.markRead(person, { chatId: chat.chatId, seq: 0 });
        assert.strictEqual(Option.getOrThrow(yield* repo.getReadState(member)).lastReadSeq, 2);
        assert.isTrue(Option.isNone(yield* Queue.poll(events)));
        const approvalWidget = yield* service.createTaskCard({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          authorAgentId: agent.agentId,
          threadId: state.threadId!,
          title: state.title,
          model: state.model,
        });
        yield* sql`UPDATE kin_widgets SET type = 'approval' WHERE org_id = ${person.orgId} AND widget_id = ${approvalWidget.widgetId}`;
        const approval = {
          orgId: person.orgId,
          chatId: chat.chatId,
          waitingId: decodeKinWaitingId("server-approval"),
          personId: person.personId,
          messageId: approvalWidget.messageId,
          widgetId: approvalWidget.widgetId,
          reason: "approval",
          createdAt: timestamp,
          resolvedAt: null,
          resolution: null,
        } as const;
        assert.include(yield* Effect.flip(repo.addWaiting(approval)), { reason: "not_allowed" });
        yield* repo.addApprovalWaiting(approval);
        const humanQuestion = yield* service.send(person, {
          chatId: chat.chatId,
          body: "Another question",
          clientMessageId: "human-question",
        });
        const anotherQuestion = yield* service.addWaiting(person, {
          ...approval,
          reason: "question",
          messageId: humanQuestion.messageId,
          widgetId: null,
        });
        const ownQuestion = yield* service.addWaiting(agent, {
          ...approval,
          messageId: question.messageId,
          widgetId: null,
          reason: "question",
        });
        for (const operation of [
          service.addWaiting(agent, { ...approval }),
          service.resolveWaiting(agent, { waitingId: approval.waitingId, resolution: "approved" }),
          service.resolveWaiting(person, { waitingId: approval.waitingId, resolution: "approved" }),
          service.resolveWaiting(agent, {
            waitingId: anotherQuestion.waitingId,
            resolution: "answered",
          }),
        ])
          assert.include(yield* Effect.flip(operation), { reason: "not_allowed" });
        const secondaryThread = ThreadId.make("secondary");
        yield* startWakeupRun(secondaryThread, "secondary");
        const secondaryAnchor = yield* service.createTaskCard({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          authorAgentId: agent.agentId,
          threadId: secondaryThread,
          title: state.title,
          model: state.model,
        });
        yield* repo.insertWidget({
          audience: "chat",
          ...secondaryAnchor,
          widgetId: KinWidgetId.make("secondary-approval"),
          type: "approval",
        });
        const secondaryWaiting = {
          ...approval,
          waitingId: KinWaitingId.make("secondary-waiting"),
          reason: "question" as const,
          messageId: secondaryAnchor.messageId,
          widgetId: secondaryAnchor.widgetId,
        };
        for (const attempt of [
          repo.addWaiting(secondaryWaiting).pipe(Effect.asVoid),
          service.addWaiting(person, secondaryWaiting).pipe(Effect.asVoid),
          repo.addWaiting({ ...secondaryWaiting, messageId: null }).pipe(Effect.asVoid),
          service.addWaiting(person, { ...secondaryWaiting, messageId: null }).pipe(Effect.asVoid),
        ])
          assert.include(yield* Effect.flip(attempt), { reason: "not_allowed" });
        for (const identity of [person, agent])
          for (const widgetId of [null, approvalWidget.widgetId])
            assert.include(
              yield* Effect.flip(
                service.addWaiting(identity, {
                  ...approval,
                  reason: "question",
                  widgetId,
                  messageId: approvalWidget.messageId,
                }),
              ),
              { reason: "not_allowed" },
            );
        assert.strictEqual(
          (yield* service.resolveWaiting(agent, {
            waitingId: ownQuestion.waitingId,
            resolution: "answered",
          })).resolution,
          "answered",
        );
        const waiting = yield* service.addWaiting(agent, {
          chatId: chat.chatId,
          personId: person.personId,
          messageId: question.messageId,
          widgetId: null,
          reason: "mention",
        });
        const done = yield* service.resolveWaiting(person, {
          waitingId: waiting.waitingId,
          resolution: "done",
        });
        assert.strictEqual(done.resolution, "done");
        assert.deepStrictEqual(
          yield* service.resolveWaiting(person, {
            waitingId: waiting.waitingId,
            resolution: "again",
          }),
          done,
        );
      }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "opening sees a chat; a reaction or card answer answers, and sees, up to its message, never back",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const member = (yield* repo.listMembersByPerson(person))[0]!;
        const marks = repo.getReadState(member).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.map((state) => ({
            seen: state?.lastReadSeq ?? 0,
            answered: state?.answeredSeq ?? 0,
          })),
        );
        const say = (body: string) =>
          service.send(agent, {
            chatId: chat.chatId,
            body,
            clientMessageId: body,
            intent: "evidence",
          });
        const first = yield* say("Invented first note");
        const card = yield* service.ask(agent, {
          chatId: chat.chatId,
          clientMessageId: "ask",
          question: "Ship today?",
          options: [
            { label: "Ship it", kind: "yes" as const },
            { label: "Wait", kind: "no" as const },
          ],
        });
        const last = yield* say("Invented last note");
        const before = yield* marks;
        assert.isAbove(yield* repo.unreadCount(member), 1);
        // Opening clears the unread count and leaves what they answered where it was.
        yield* service.markRead(person, { chatId: chat.chatId, seq: last.seq });
        assert.deepStrictEqual(yield* marks, { seen: last.seq, answered: before.answered });
        assert.strictEqual(yield* repo.unreadCount(member), 0);
        // A card answer answers up to the card's own message, not past it.
        yield* service.act(person, {
          widgetId: card.widgetId,
          revision: 1,
          actionId: "choose",
          value: "option-1",
          clientActionId: "tap",
        });
        const asked = Option.getOrThrow(yield* repo.getMessage(card));
        assert.deepStrictEqual(yield* marks, { seen: last.seq, answered: asked.seq });
        // The chat's first backlog carries the viewer's own seen mark, never another member's.
        const agentMember = (yield* repo.listMembers(chat)).find(
          (row) => row.principal._tag === "agent",
        )!;
        yield* repo.markRead({ ...agentMember, seq: last.seq, updatedAt: asked.createdAt });
        const opening = yield* Stream.runHead(service.subscribe(person, { chatId: chat.chatId }));
        const backlog = Option.getOrThrow(opening);
        assert.strictEqual(backlog._tag === "backlog" ? backlog.readSeq : null, last.seq);
        // A reaction on an older message leaves both marks where they are.
        yield* service.react(person, { messageId: first.messageId, emoji: "❤️", on: true });
        assert.deepStrictEqual(yield* marks, { seen: last.seq, answered: asked.seq });
        yield* service.react(person, { messageId: last.messageId, emoji: "❤️", on: true });
        assert.deepStrictEqual(yield* marks, { seen: last.seq, answered: last.seq });
        // An approval card decided on their own tap answers up to its message, never back.
        const approvalOn = (actionId: KinActionId, message: { readonly messageId: KinMessageId }) =>
          repo.insertWidget({
            ...card,
            audience: "chat",
            widgetId: KinWidgetId.make(kinApprovalWidgetId(actionId)),
            messageId: message.messageId,
            type: "approval",
          });
        const early = KinActionId.make("act-early");
        const late = KinActionId.make("act-late");
        yield* approvalOn(early, first);
        const asking = yield* say("Invented approval note");
        yield* approvalOn(late, asking);
        assert.strictEqual(yield* repo.unreadCount(member), 1);
        yield* service.answeredApproval([person], late);
        assert.deepStrictEqual(yield* marks, { seen: asking.seq, answered: asking.seq });
        assert.strictEqual(yield* repo.unreadCount(member), 0);
        yield* service.answeredApproval([person], early);
        assert.deepStrictEqual(yield* marks, { seen: asking.seq, answered: asking.seq });
      }).pipe(Effect.provide(layer)),
  );
  it.effect("filters every hub event against current viewer membership at delivery", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed(true);
      const hub = yield* Hub.KinChatHub;
      const viewer = yield* hub.subscribeForViewer(person);
      const other = yield* repo.createChat({
        ...chat,
        chatId: decodeKinChatId("other-chat"),
        kind: "project_group",
        directKey: null,
      });
      const agentMember = (yield* repo.listMembers(chat)).find(
        (row) => row.principal._tag === "agent",
      );
      const personMember = (yield* repo.listMembers(chat)).find(
        (row) => row.principal._tag === "person",
      );
      assert.isDefined(agentMember);
      assert.isDefined(personMember);
      yield* repo.addMember({
        ...agentMember,
        chatId: other.chatId,
        memberId: decodeKinMemberId("other-agent"),
      });
      const message = yield* service.send(agent, {
        chatId: other.chatId,
        body: "Private",
        clientMessageId: "private",
        intent: "evidence",
      });
      const widget = yield* service.createTaskCard({
        audience: "chat",
        orgId: person.orgId,
        chatId: other.chatId,
        authorAgentId: agent.agentId,
        threadId: state.threadId!,
        title: state.title,
        model: state.model,
      });
      const events: ReadonlyArray<Hub.KinChatHubEvent> = [
        { type: "chat.created", orgId: person.orgId, chat: other },
        { type: "message.posted", orgId: person.orgId, message },
        {
          type: "message.posted",
          orgId: person.orgId,
          message: { ...message, status: "suggested" },
        },
        { type: "widget.updated", orgId: person.orgId, widget },
        {
          type: "waiting.updated",
          orgId: person.orgId,
          item: {
            orgId: person.orgId,
            chatId: other.chatId,
            waitingId: decodeKinWaitingId("private-waiting"),
            personId: person.personId,
            messageId: message.messageId,
            widgetId: null,
            reason: "suggestion",
            createdAt: timestamp,
            resolvedAt: null,
            resolution: null,
          },
        },
        {
          type: "read.updated",
          orgId: person.orgId,
          chatId: other.chatId,
          memberId: agentMember.memberId,
          seq: 1,
        },
      ];
      for (const event of events) yield* hub.publish(event);
      const marker: Hub.KinChatHubEvent = {
        type: "read.updated",
        orgId: person.orgId,
        chatId: chat.chatId,
        memberId: personMember.memberId,
        seq: 0,
      };
      yield* hub.publish(marker);
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(viewer)), marker);
      const joined = yield* repo.addMember({
        ...personMember,
        chatId: other.chatId,
        memberId: decodeKinMemberId("other-person"),
      });
      for (const event of events) yield* hub.publish(event);
      yield* repo.leaveChat({ ...joined, leftAt: timestamp });
      yield* hub.publish(marker);
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(viewer)), marker);
      yield* repo.addMember(joined);
      for (const event of events) yield* hub.publish(event);
      assert.deepStrictEqual(
        yield* Stream.runCollect(viewer.pipe(Stream.take(events.length))),
        events.map((event) => {
          if (event.type !== "message.posted") return event;
          const { clientMessageId: _id, ...visible } = event.message;
          return { ...event, message: visible };
        }),
      );
      const agentViewer = yield* hub.subscribeForViewer(agent);
      const suggestion: Hub.KinChatHubEvent = {
        type: "message.posted",
        orgId: person.orgId,
        message: {
          ...message,
          chatId: chat.chatId,
          status: "suggested",
          author: { _tag: "human", personId: person.personId, memberId: personMember.memberId },
        },
      };
      yield* hub.publish(suggestion);
      yield* hub.publish(marker);
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(agentViewer)), marker);
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(viewer)), suggestion);
      const waitingEvent = events.find((event) => event.type === "waiting.updated");
      assert.isDefined(waitingEvent);
      if (waitingEvent.type === "waiting.updated")
        yield* hub.publish({
          ...waitingEvent,
          item: { ...waitingEvent.item, personId: KinPersonId.make("someone-else") },
        });
      yield* hub.publish(marker);
      assert.deepStrictEqual(Option.getOrThrow(yield* Stream.runHead(viewer)), marker);
    }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "requires an owner to remove members and publishes cancelled waiting only after commit",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, chat } = yield* seed();
        const hub = yield* Hub.KinChatHub;
        const sql = yield* SqlClient.SqlClient;
        const other = { ...person, personId: KinPersonId.make("other-person") };
        yield* repo.insertPerson({
          ...other,
          handle: "other",
          displayName: "Other",
          githubLogin: null,
          createdAt: timestamp,
        });
        const member = yield* repo.addMember({
          orgId: person.orgId,
          chatId: chat.chatId,
          memberId: KinMemberId.make("other-member"),
          principal: other,
          role: "member",
          joinedAt: timestamp,
          leftAt: null,
          mutedUntil: null,
        });
        const waiting = yield* service.addWaiting(person, {
          chatId: chat.chatId,
          personId: other.personId,
          messageId: null,
          widgetId: null,
          reason: "mention",
        });
        const published: Array<Hub.KinChatHubEvent> = [];
        const monitored = yield* Service.KinChatService.pipe(
          Effect.provide(
            Layer.fresh(Service.layer).pipe(
              Layer.provide(
                Layer.succeed(Hub.KinChatHub, {
                  ...hub,
                  publish: (event) =>
                    hub.publish(event).pipe(
                      Effect.andThen(
                        sql.afterCommit(
                          Effect.sync(() => {
                            published.push(event);
                          }),
                        ),
                      ),
                    ),
                }),
              ),
            ),
          ),
        );
        assert.include(yield* Effect.flip(monitored.leaveChat(other, member)), {
          reason: "not_allowed",
        });
        yield* sql
          .withTransaction(
            monitored.leaveChat(person, member).pipe(Effect.andThen(Effect.fail("rollback"))),
          )
          .pipe(Effect.flip);
        assert.deepStrictEqual(published, []);
        assert.deepStrictEqual(yield* repo.listOpenWaiting(other), [waiting]);
        const chatEvents = yield* Stream.toQueue(
          service.subscribe(other, { chatId: chat.chatId }),
          { capacity: "unbounded" },
        );
        assert.strictEqual((yield* Queue.take(chatEvents))._tag, "backlog");
        const updates = yield* Stream.toQueue(service.subscribeChats([other], {}), {
          capacity: "unbounded",
        });
        assert.strictEqual((yield* Queue.take(updates))._tag, "snapshot");
        yield* monitored.leaveChat(person, member);
        const cancelled = Option.getOrThrow(yield* repo.getWaiting(waiting));
        assert.strictEqual(cancelled.resolution, "cancelled");
        const markerChat = yield* repo.createChat({
          ...chat,
          chatId: KinChatId.make("marker-chat"),
          kind: "project_group",
          directKey: null,
        });
        yield* repo.addMember({
          ...member,
          memberId: KinMemberId.make("marker-member"),
          chatId: markerChat.chatId,
        });
        yield* hub.publish({ type: "chat.created", orgId: other.orgId, chat: markerChat });
        assert.deepStrictEqual(yield* Queue.take(updates), { _tag: "waiting", item: cancelled });
        assert.strictEqual(published.length, 2);
        assert.strictEqual((yield* Queue.take(updates))._tag, "chat");
        assert.deepStrictEqual(yield* Queue.take(chatEvents), {
          _tag: "member",
          member: Option.getOrThrow(yield* repo.getMember(member)),
        });
        assert.isTrue(Cause.isDone(yield* Queue.take(chatEvents).pipe(Effect.flip)));
        assert.deepStrictEqual(published[0], {
          type: "waiting.updated",
          orgId: person.orgId,
          item: cancelled,
        });
        assert.deepStrictEqual(yield* repo.listOpenWaiting(other), []);
        yield* repo.addMember(member);
        assert.deepStrictEqual(yield* repo.listOpenWaiting(other), []);
      }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "previews a chat by its latest message the feed still shows, never a dismissed one",
    () =>
      Effect.gen(function* () {
        const { service, person, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const hello = yield* service.send(person, {
          chatId: chat.chatId,
          body: "Hello",
          clientMessageId: "hello",
        });
        const notice = yield* service.notice({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          messageId: KinMessageId.make("retired-notice"),
          body: "A retired notice",
        });
        yield* sql`UPDATE kin_messages SET status = 'dismissed'
        WHERE message_id = ${notice.message.messageId}`;
        // Kin's own notes from earlier versions: a plain row, and a card about a memory change.
        yield* service.notice({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          messageId: KinMessageId.make("old-note"),
          body: "Forgot: the old office address",
        });
        const saved = yield* service.notice({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          messageId: KinMessageId.make("old-card"),
          body: "Memory: 1 change",
        });
        const repo = yield* Repository.KinChatRepository;
        yield* repo.insertWidget({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          widgetId: KinWidgetId.make("memory-changes:lead:1"),
          messageId: saved.message.messageId,
          widgetClass: "native",
          type: "memory_changes",
          state: { items: [], more: 0 },
          source: null,
          feed: null,
          awaiting: [],
          pinnedAt: null,
          closedAt: null,
          updatedAt: saved.message.createdAt,
        });
        const list = Option.getOrThrow(yield* Stream.runHead(service.subscribeChats([person], {})));
        if (list._tag !== "snapshot") return assert.fail("Expected snapshot");
        const row = list.chats.find((candidate) => candidate.chatId === chat.chatId);
        assert.strictEqual(row?.lastMessage?.messageId, hello.messageId);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a Chats row keeps its time for everyone; only a hidden hand-off row is skipped", () =>
    Effect.gen(function* () {
      const { repo, service, person: rhea, chat } = yield* seed(true);
      const { orgId } = rhea;
      const arjun = { ...rhea, personId: KinPersonId.make("arjun") };
      yield* repo.insertPerson({
        orgId,
        personId: arjun.personId,
        displayName: "Arjun",
        handle: "arjun",
        githubLogin: null,
        createdAt: timestamp,
      });
      const group = yield* repo.createChat({
        orgId,
        chatId: KinChatId.make("tidewater"),
        kind: "project_group",
        title: "Tidewater Freight",
        teamId: null,
        directKey: null,
        createdAt: timestamp,
        lastMessageAt: null,
        archivedAt: null,
      });
      yield* repo.addMember({
        orgId,
        chatId: group.chatId,
        memberId: KinMemberId.make("tidewater-rhea"),
        principal: { _tag: "person", personId: rhea.personId },
        role: "owner",
        joinedAt: timestamp,
        leftAt: null,
        mutedUntil: null,
      });
      yield* TestClock.adjust("1 hour");
      const before = yield* service.send(rhea, {
        chatId: group.chatId,
        body: "The Tidewater Freight order is ready.",
        clientMessageId: "order-ready",
      });
      const direct = yield* service.send(rhea, {
        chatId: chat.chatId,
        body: "Check the Tidewater Freight order.",
        clientMessageId: "check-order",
      });
      yield* TestClock.adjust("1 hour");
      yield* repo.addMember({
        orgId,
        chatId: group.chatId,
        memberId: KinMemberId.make("tidewater-arjun"),
        principal: { _tag: "person", personId: arjun.personId },
        role: "member",
        joinedAt: "1970-01-01T02:00:00.000Z",
        leftAt: null,
        mutedUntil: null,
      });
      yield* service.notice({
        orgId,
        chatId: chat.chatId,
        audience: "owner",
        messageId: KinMessageId.make("kin-handoff:00000000000000000000000000000003"),
        body: "Check the order.",
        silent: true,
        relay: { kind: "sent_by", agentId },
      });
      const snapshots = yield* Effect.forEach([arjun, rhea], (viewer) =>
        Stream.runHead(service.subscribeChats([viewer], {})).pipe(Effect.map(Option.getOrThrow)),
      );
      const [arjunList, rheaList] = snapshots;
      if (arjunList?._tag !== "snapshot" || rheaList?._tag !== "snapshot")
        return assert.fail("Expected Chats snapshots");
      const arjunRow = arjunList.chats.find((row) => row.chatId === group.chatId);
      assert.strictEqual(arjunRow?.lastMessageAt, before.createdAt);
      assert.isNull(arjunRow?.lastMessage);
      const rheaRow = rheaList.chats.find((row) => row.chatId === chat.chatId);
      assert.strictEqual(rheaRow?.lastMessageAt, direct.createdAt);
      assert.strictEqual(rheaRow?.lastMessage?.messageId, direct.messageId);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("an owner's answer landing as a co-owner's list reads it still leaves her list", () =>
    Effect.gen(function* () {
      const { service, person, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
        VALUES ('meera', ${person.orgId}, 'meera', 'Meera Shah', ${timestamp}, 'co_owner')`;
      yield* sql`INSERT INTO kin_waiting (waiting_id, org_id, person_id, chat_id, message_id,
          widget_id, reason, created_at)
        VALUES ('owner-ask', ${person.orgId}, ${person.personId}, ${chat.chatId}, NULL, NULL,
          'question', ${timestamp})`;
      const meera = { ...person, personId: decodeKinPersonId("meera") };
      const list = yield* Stream.toQueue(
        service.subscribeChats([meera], { orgId: person.orgId, acceptWaitsFor: true }),
        { capacity: "unbounded" },
      );
      // Her snapshot read it open; the owner settled it before the list was handed out.
      const first = yield* Queue.take(list);
      assert.deepStrictEqual(
        first._tag === "snapshot" && first.waiting.map((item) => item.waitingId),
        [decodeKinWaitingId("owner-ask")],
      );
      const [row] = yield* sql<{ resolvedAt: string | null }>`SELECT resolved_at AS "resolvedAt"
        FROM kin_waiting WHERE waiting_id = 'owner-ask'`;
      assert.isNotNull(row?.resolvedAt);
      const left = yield* Queue.take(list);
      assert.isTrue(
        left._tag === "waiting" &&
          left.item.waitingId === "owner-ask" &&
          left.item.resolvedAt !== null,
      );
    }).pipe(Effect.scoped, Effect.provide(answeredAsReadLayer)),
  );
  it.effect(
    "sends a page's line for its body to a list that reads previews, whole while an item waits on it",
    () =>
      Effect.gen(function* () {
        const { service, person, agent, chat } = yield* seed();
        const body = `## Needs you\n- Approve the venue deposit\n\n## Money\n${"- An invented invoice, paid in full.\n".repeat(20)}`;
        const page = yield* service.notice({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          messageId: KinMessageId.make("page"),
          body,
        });
        const rowOf = (event: KinChatListEvent) =>
          event._tag === "snapshot"
            ? event.chats.find((row) => row.chatId === chat.chatId)
            : event._tag === "chat"
              ? event.chat
              : undefined;
        const whole = rowOf(
          Option.getOrThrow(yield* Stream.runHead(service.subscribeChats([person], {}))),
        );
        assert.strictEqual(whole?.lastMessage?.body, body);
        assert.isUndefined(whole?.lastPreview);
        const updates = yield* Stream.toQueue(
          service.subscribeChats([person], { acceptPreview: true }),
          { capacity: "unbounded" },
        );
        const short = rowOf(yield* Queue.take(updates));
        assert.deepStrictEqual(short?.lastPreview, {
          gist: "Approve the venue deposit",
          brief: false,
        });
        assert.strictEqual(short?.lastMessage?.body, body.slice(0, 280));
        // The waiting row shows the message's own words, so it comes whole again.
        yield* service.addWaiting(agent, {
          chatId: chat.chatId,
          personId: person.personId,
          messageId: page.message.messageId,
          widgetId: null,
          reason: "question",
        });
        assert.strictEqual((yield* Queue.take(updates))._tag, "waiting");
        assert.deepStrictEqual(rowOf(yield* Queue.take(updates)), whole);
      }).pipe(Effect.provide(layer)),
  );
  it.effect("builds the chat list in a fixed number of statements, not a few per chat", () =>
    Effect.gen(function* () {
      const { repo, service, person } = yield* seed();
      const statements: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (typeof query === "string") statements.push(query);
          };
          return span;
        },
      });
      const listed = Effect.fn("test.listed")(function* () {
        statements.length = 0;
        const list = Option.getOrThrow(
          yield* Stream.runHead(service.subscribeChats([person], {})).pipe(
            Effect.withTracer(tracer),
          ),
        );
        if (list._tag !== "snapshot") return assert.fail("Expected snapshot");
        return { list, count: statements.length };
      });
      const addGroups = Effect.fn("test.addGroups")(function* (from: number, to: number) {
        for (let index = from; index < to; index += 1) {
          const chatId = KinChatId.make(`group-${index}`);
          yield* repo.createChat({
            orgId: person.orgId,
            chatId,
            kind: "project_group",
            title: `Invented group ${index}`,
            teamId: null,
            directKey: null,
            createdAt: timestamp,
            lastMessageAt: null,
            archivedAt: null,
          });
          yield* repo.addMember({
            orgId: person.orgId,
            chatId,
            memberId: KinMemberId.make(`group-${index}-rhea`),
            principal: { _tag: "person", personId: person.personId },
            role: "owner",
            joinedAt: timestamp,
            leftAt: null,
            mutedUntil: null,
          });
          yield* service.send(person, {
            chatId,
            body: `Invented note ${index} about the venue`,
            clientMessageId: `group-${index}`,
          });
        }
      });
      yield* addGroups(0, 2);
      const few = yield* listed();
      yield* addGroups(2, 8);
      const many = yield* listed();
      assert.strictEqual(many.list.chats.length, few.list.chats.length + 6);
      // Per chat: the chat, the viewer's member row, the last messages and their cards.
      assert.isAtMost(many.count - few.count, 6 * 4);
      // What a row may link to (every client, project and deal the viewer sees) is read once a list.
      assert.strictEqual(
        statements.filter((query) =>
          query.includes("register_id IN ('clients', 'projects', 'deals')"),
        ).length,
        1,
      );
    }).pipe(Effect.provide(layer)),
  );
  it.effect("mutes and unmutes a chat for the caller only, live in their list", () =>
    Effect.gen(function* () {
      const { service, person, chat } = yield* seed();
      const updates = yield* Stream.toQueue(service.subscribeChats([person], {}), {
        capacity: "unbounded",
      });
      assert.strictEqual((yield* Queue.take(updates))._tag, "snapshot");
      const mine = Effect.map(Queue.take(updates), (event) =>
        event._tag === "chat"
          ? Object.fromEntries(
              event.chat.members.map((member) => [member.principal._tag, member.mutedUntil]),
            )
          : event._tag,
      );
      const muted = yield* service.mute(person, { chatId: chat.chatId, muted: true });
      assert.isAbove(Date.parse(muted.mutedUntil ?? ""), Date.parse("9999-01-01T00:00:00Z"));
      // The agent's own mute is separate and stays off.
      assert.deepStrictEqual(yield* mine, { person: muted.mutedUntil, agent: null });
      // Muting twice changes nothing, so the list sends nothing.
      yield* service.mute(person, { chatId: chat.chatId, muted: true });
      assert.isNull(
        (yield* service.mute(person, { chatId: chat.chatId, muted: false })).mutedUntil,
      );
      assert.deepStrictEqual(yield* mine, { person: null, agent: null });
    }).pipe(Effect.provide(presenceLayer)),
  );
  it.effect("pins and unpins a chat for the caller only, live in their list", () =>
    Effect.gen(function* () {
      const { service, person, chat } = yield* seed();
      const updates = yield* Stream.toQueue(service.subscribeChats([person], {}), {
        capacity: "unbounded",
      });
      assert.strictEqual((yield* Queue.take(updates))._tag, "snapshot");
      const mine = Effect.map(Queue.take(updates), (event) =>
        event._tag === "chat"
          ? Object.fromEntries(
              event.chat.members.map((member) => [member.principal._tag, member.pinnedAt]),
            )
          : event._tag,
      );
      const at = DateTime.formatIso(yield* DateTime.now);
      const pinned = yield* service.pin(person, { chatId: chat.chatId, pinned: true });
      assert.strictEqual(pinned.pinnedAt, at);
      assert.deepStrictEqual(yield* mine, { person: pinned.pinnedAt, agent: undefined });
      // Pinning again keeps the first pin's time, so the order pinned holds.
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(
        (yield* service.pin(person, { chatId: chat.chatId, pinned: true })).pinnedAt,
        pinned.pinnedAt,
      );
      assert.notProperty(
        yield* service.pin(person, { chatId: chat.chatId, pinned: false }),
        "pinnedAt",
      );
      assert.deepStrictEqual(yield* mine, { person: undefined, agent: undefined });
    }).pipe(Effect.provide(presenceLayer)),
  );
  it.effect("puts an agent's replaced latest message in a connected list as its preview", () =>
    Effect.gen(function* () {
      const { repo, service, person, agent, chat } = yield* seed();
      const sql = yield* SqlClient.SqlClient;
      const hub = yield* Hub.KinChatHub;
      const sent = yield* service.send(agent, {
        chatId: chat.chatId,
        body: "Invoice unpaid",
        intent: "evidence",
        clientMessageId: "unpaid",
      });
      const updates = yield* Stream.toQueue(service.subscribeChats([person], {}), {
        capacity: "unbounded",
      });
      assert.strictEqual((yield* Queue.take(updates))._tag, "snapshot");
      // As `replaceOwn` does: the body in place, marked edited, told after commit.
      const amend = Effect.fn("test.amend")(function* (body: string) {
        yield* sql`UPDATE kin_messages SET body = ${body}, edited_at = ${timestamp}
          WHERE message_id = ${sent.messageId}`;
        const message = Option.getOrThrow(
          yield* repo.getMessage({ orgId: person.orgId, messageId: sent.messageId }),
        );
        yield* hub.publish({ type: "message.changed", orgId: person.orgId, message });
      });
      yield* amend("Invoice paid");
      const next = yield* Queue.take(updates);
      assert.strictEqual(
        next._tag === "chat" ? next.chat.lastMessage?.body : next._tag,
        "Invoice paid",
      );
      // The same row again sends nothing: the next event is the one after it.
      yield* amend("Invoice paid");
      yield* amend("Invoice paid on Friday");
      const after = yield* Queue.take(updates);
      assert.strictEqual(
        after._tag === "chat" ? after.chat.lastMessage?.body : after._tag,
        "Invoice paid on Friday",
      );
    }).pipe(Effect.provide(presenceLayer)),
  );
  it.effect("marks a chat working in the list while its agent's run is live", () =>
    Effect.gen(function* () {
      const { service, person, chat } = yield* seed();
      const presence = yield* Presence.KinPresence;
      const updates = yield* Stream.toQueue(service.subscribeChats([person], {}), {
        capacity: "unbounded",
      });
      const initial = yield* Queue.take(updates);
      assert.strictEqual(initial._tag, "snapshot");
      if (initial._tag !== "snapshot") return;
      assert.isFalse(initial.chats.find((row) => row.chatId === chat.chatId)?.working);
      const wakeupId = KinWakeupId.make("waiting-turn");
      const nextWakeupId = KinWakeupId.make("next-turn");
      const line = { agentId, wakeupId, label: null, startedAt: timestamp, since: timestamp };
      const next = Effect.map(Queue.take(updates), (event) =>
        event._tag === "chat" ? [event.chat.working, event.chat.activeWakeups] : event._tag,
      );
      // A queued message does not own an active wake-up.
      yield* presence.set(person.orgId, chat.chatId, {
        ...line,
        wakeupId: null,
        state: "starting",
      });
      assert.deepStrictEqual(yield* next, [true, undefined]);
      yield* presence.clear(person.orgId, chat.chatId, agentId);
      assert.deepStrictEqual(yield* next, [false, undefined]);
      yield* presence.set(person.orgId, chat.chatId, { ...line, state: "thinking" });
      assert.deepStrictEqual(yield* next, [true, [{ agentId, wakeupId }]]);
      yield* presence.set(person.orgId, chat.chatId, {
        ...line,
        wakeupId: nextWakeupId,
        state: "thinking",
      });
      assert.deepStrictEqual(yield* next, [true, [{ agentId, wakeupId: nextWakeupId }]]);
      yield* presence.set(person.orgId, chat.chatId, {
        ...line,
        wakeupId: nextWakeupId,
        state: "paused",
      });
      assert.deepStrictEqual(yield* next, [false, [{ agentId, wakeupId: nextWakeupId }]]);
      yield* presence.set(person.orgId, chat.chatId, {
        ...line,
        wakeupId: nextWakeupId,
        state: "deferred",
      });
      assert.deepStrictEqual(yield* next, [false, undefined]);
      yield* presence.set(person.orgId, chat.chatId, { ...line, state: "thinking" });
      assert.deepStrictEqual(yield* next, [true, [{ agentId, wakeupId }]]);
      yield* presence.clear(person.orgId, chat.chatId, agentId);
      assert.deepStrictEqual(yield* next, [false, undefined]);
    }).pipe(Effect.provide(presenceLayer)),
  );
  it.effect(
    "clears a chat for good: messages, cards, reactions and files go, but a doc's image stays and is counted; the chat, its members, memory and seq stay",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const presence = yield* Presence.KinPresence;
        const [turn] = yield* sql<{ wakeupId: string }>`SELECT wakeup_id AS "wakeupId"
          FROM kin_wakeups WHERE org_id = ${person.orgId} AND status = 'running'`;
        const photo = yield* service.send(person, {
          chatId: chat.chatId,
          body: "The launch code is tangerine",
          clientMessageId: "photo",
          attachments: [yield* uploadPhoto("whiteboard.png")],
          uploader: TEST_UPLOAD_OWNER,
        });
        const inDoc = (yield* service.send(person, {
          chatId: chat.chatId,
          body: "The invented chart",
          clientMessageId: "doc-photo",
          attachments: [yield* uploadPhoto("chart.png")],
          uploader: TEST_UPLOAD_OWNER,
        })).attachments![0]!.id;
        yield* sql`INSERT INTO kin_doc_files (org_id, record_id, attachment_id, mime_type, page_sha256, created_at)
          VALUES (${person.orgId}, 'invented-doc', ${inDoc}, 'image/png', NULL, 0)`;
        // Another org's doc naming this chat's photo keeps nothing here.
        yield* sql`INSERT INTO kin_orgs (org_id, name, created_at) VALUES ('another-org', 'Other', ${timestamp})`;
        yield* sql`INSERT INTO kin_doc_files (org_id, record_id, attachment_id, mime_type, page_sha256, created_at)
          VALUES ('another-org', 'their-doc', ${photo.attachments![0]!.id}, 'image/png', NULL, 0)`;
        const answer = yield* service.send(agent, {
          chatId: chat.chatId,
          clientMessageId: "lead-answer",
          body: "Noted. Shall I ship it?",
          intent: "question",
        });
        yield* service.react(person, { messageId: answer.messageId, emoji: "👍", on: true });
        const card = yield* service.createTaskCard({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          authorAgentId: agent.agentId,
          threadId: state.threadId!,
          title: state.title,
          model: state.model,
        });
        yield* service.notice({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          messageId: KinMessageId.make("needs-owner"),
          body: "A run failed",
          waitingFor: person.personId,
        });
        yield* service.markRead(person, { chatId: chat.chatId, seq: answer.seq });
        const muted = yield* service.mute(person, { chatId: chat.chatId, muted: true });
        // What a clear must leave alone: what the lead remembers and what it is due to do.
        yield* sql`INSERT INTO kin_memory_heads (org_id, branch, head) VALUES (${person.orgId}, 'main', 'head')`;
        yield* sql`INSERT INTO kin_scheduled_tasks (org_id, item_id, chat_id, state, paused, recorded_at, updated_at)
          VALUES (${person.orgId}, 'weekly-digest', ${chat.chatId}, 'active', 0, ${timestamp}, 0)`;
        // The lead is mid-reply to the owner's first message, its draft already on screen.
        yield* presence.draft(person.orgId, chat.chatId, {
          draftId: "draft",
          agentId,
          wakeupId: KinWakeupId.make(turn!.wakeupId),
          text: "Half a reply",
        });
        assert.lengthOf((yield* presence.snapshot(person.orgId, chat.chatId)).drafts, 1);
        const before = yield* kinRowCounts;
        const held = yield* repo.getChat(chat);
        assert.isTrue(Option.isSome(held));
        if (Option.isNone(held)) return;
        const feed = yield* Stream.toQueue(service.subscribe(person, { chatId: chat.chatId }), {
          capacity: "unbounded",
        });
        const opened = yield* Queue.take(feed);
        assert.strictEqual(opened._tag, "backlog");
        if (opened._tag !== "backlog") return;
        const list = yield* Stream.toQueue(service.subscribeChats([person], {}), {
          capacity: "unbounded",
        });
        assert.strictEqual((yield* Queue.take(list))._tag, "snapshot");

        // The confirm asks first, and asking changes nothing.
        assert.deepStrictEqual(
          yield* service.clear(person, { chatId: chat.chatId, preview: true }),
          {
            keptFiles: 1,
          },
        );
        assert.deepStrictEqual(yield* kinRowCounts, before);

        assert.deepStrictEqual(yield* service.clear(person, { chatId: chat.chatId }), {
          keptFiles: 1,
        });

        const after = yield* kinRowCounts;
        assert.deepStrictEqual(
          Object.keys(before).filter((table) => before[table] !== after[table]),
          [
            "kin_floor_grants",
            "kin_floor_runs",
            "kin_message_attachments",
            "kin_messages",
            "kin_reaction_wakes",
            "kin_reactions",
            "kin_widgets",
          ],
        );
        for (const table of ["kin_messages", "kin_widgets", "kin_reactions"])
          assert.strictEqual(after[table], 0, table);
        assert.deepStrictEqual(yield* storedFiles, [`${inDoc}.png`]);
        assert.isFalse(yield* service.attachmentReadable(person, photo.attachments![0]!.id));
        // The doc still shows it to the person who reads Docs.
        assert.isTrue(yield* service.attachmentReadable(person, inDoc));
        // The chat is as empty as a new one, and still the same chat.
        const cleared = yield* repo.getChat(chat);
        assert.deepInclude(Option.getOrThrow(cleared), {
          lastSeq: held.value.lastSeq,
          lastMessageAt: null,
        });
        assert.deepStrictEqual(
          yield* service.history(person, {
            chatId: chat.chatId,
            beforeSeq: held.value.lastSeq + 1,
            limit: 50,
          }),
          { messages: [], widgets: [], hasMore: false, reactions: [] },
        );
        // The list hears each closed waiting item (the lead's question, the notice), then the row.
        for (const _ of [1, 2]) {
          const closed = yield* Queue.take(list);
          assert.strictEqual(closed._tag, "waiting");
          if (closed._tag !== "waiting") return;
          assert.deepInclude(closed.item, { messageId: null, widgetId: null });
          assert.isNotNull(closed.item.resolvedAt);
        }
        const row = yield* Queue.take(list);
        assert.strictEqual(row._tag, "chat");
        if (row._tag !== "chat") return;
        assert.deepInclude(row.chat, { lastMessage: null, unread: 0 });
        assert.strictEqual(
          row.chat.members.find((member) => member.principal._tag === "person")?.mutedUntil,
          muted.mutedUntil,
        );
        // The open feed empties at once; a client that was away learns it from its old cursor.
        const reset = yield* Queue.take(feed);
        // `clearedSeq` tells clients nothing older is left to page in, since seqs keep counting.
        assert.deepInclude(reset, {
          _tag: "reset",
          cleared: true,
          lastSeq: held.value.lastSeq,
          clearedSeq: held.value.lastSeq,
        });
        if (reset._tag !== "reset") return;
        const resume = (afterChangeSeq: number | undefined) =>
          service
            .subscribe(person, { chatId: chat.chatId, afterSeq: opened.lastSeq, afterChangeSeq })
            .pipe(Stream.take(1), Stream.runHead, Effect.map(Option.getOrThrow));
        assert.deepInclude(yield* resume(opened.lastChangeSeq), { _tag: "reset", cleared: true });
        assert.deepInclude(yield* resume(reset.lastChangeSeq), {
          _tag: "backlog",
          messages: [],
          clearedSeq: held.value.lastSeq,
        });
        // Nothing waits on the owner, and the turn that was answering a deleted message is over:
        // marked aborted, its draft withheld, its message never handed to a later wake-up.
        assert.deepStrictEqual(yield* repo.listOpenWaiting(person), []);
        assert.deepStrictEqual(
          yield* sql`SELECT w.aborted_at IS NOT NULL AS aborted, e.state FROM kin_wakeups w
            JOIN kin_events e ON e.org_id = w.org_id AND e.wakeup_id = w.wakeup_id
            WHERE w.org_id = ${person.orgId} AND w.wakeup_id = ${turn!.wakeupId}`,
          [{ aborted: 1, state: "expired" }],
        );
        assert.deepStrictEqual((yield* presence.snapshot(person.orgId, chat.chatId)).drafts, []);
        // Seqs keep counting, and a worker still running gets its card back when it next reports.
        const next = yield* service.send(person, {
          chatId: chat.chatId,
          body: "Fresh start",
          clientMessageId: "fresh",
        });
        assert.strictEqual(next.seq, held.value.lastSeq + 1);
        const again = yield* service.createTaskCard({
          audience: "chat",
          orgId: person.orgId,
          chatId: chat.chatId,
          authorAgentId: agent.agentId,
          threadId: state.threadId!,
          title: state.title,
          model: state.model,
        });
        assert.strictEqual(again.widgetId, card.widgetId);
        assert.notStrictEqual(again.messageId, card.messageId);
      }).pipe(Effect.provide(clearLayer)),
  );

  it.effect(
    "lets the owner clear a group and their own chat with a lead, and a teammate only their own chat with a lead",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const teammate = (id: string) =>
          Effect.gen(function* () {
            const identity = { ...person, personId: decodeKinPersonId(id) };
            yield* repo.insertPerson({
              ...identity,
              handle: id,
              displayName: id,
              githubLogin: null,
              createdAt: timestamp,
            });
            return identity;
          });
        const join = (
          chatId: KinChatId,
          principal:
            | { _tag: "person"; personId: KinPersonId }
            | { _tag: "agent"; agentId: KinAgentId },
          role: "owner" | "member" | "guest",
        ) =>
          repo.addMember({
            orgId: person.orgId,
            chatId,
            memberId: decodeKinMemberId(
              `${chatId}:${principal._tag === "person" ? principal.personId : principal.agentId}`,
            ),
            principal,
            role,
            joinedAt: timestamp,
            leftAt: null,
            mutedUntil: null,
          });
        // A teammate's own chat with the owner's lead: the teammate and the lead, nobody else.
        const directWith = Effect.fn("test.directWith")(function* (identity: typeof person) {
          const direct = yield* repo.createChat({
            orgId: person.orgId,
            chatId: decodeKinChatId(`direct-${identity.personId}`),
            kind: "direct",
            directKey: `${identity.personId}:${agentId}`,
            title: null,
            teamId: null,
            lastMessageAt: null,
            createdAt: timestamp,
            archivedAt: null,
          });
          yield* join(direct.chatId, { _tag: "person", personId: identity.personId }, "member");
          yield* join(direct.chatId, { _tag: "agent", agentId }, "member");
          return direct;
        });
        const suraj = yield* teammate("suraj");
        const mira = yield* teammate("mira");
        const surajs = yield* directWith(suraj);
        const miras = yield* directWith(mira);
        const group = yield* repo.createChat({
          orgId: person.orgId,
          chatId: decodeKinChatId("group"),
          kind: "team_group",
          directKey: null,
          title: "Launch",
          teamId: null,
          lastMessageAt: null,
          createdAt: timestamp,
          archivedAt: null,
        });
        yield* join(group.chatId, { _tag: "person", personId: person.personId }, "owner");
        yield* join(group.chatId, { _tag: "agent", agentId }, "member");
        yield* join(group.chatId, { _tag: "person", personId: suraj.personId }, "member");
        const say = (who: typeof person, chatId: KinChatId) =>
          service.send(who, { chatId, body: "Junk", clientMessageId: `${who.personId}:${chatId}` });
        yield* say(suraj, surajs.chatId);
        yield* say(mira, miras.chatId);
        yield* say(suraj, group.chatId);
        yield* sql`INSERT INTO kin_memory_heads (org_id, branch, head) VALUES (${person.orgId}, 'main', 'head')`;
        const messages = () =>
          sql<{ chatId: string; n: number }>`SELECT chat_id AS "chatId", COUNT(*) AS n
            FROM kin_messages WHERE org_id = ${person.orgId} GROUP BY chat_id ORDER BY chat_id`;
        const full = yield* messages();
        const refused = [
          // Being in a group is not owning it.
          [suraj, group.chatId, "not_allowed"],
          // A chat the caller is not in does not exist for them, whoever they are.
          [suraj, chat.chatId, "not_found"],
          [suraj, miras.chatId, "not_found"],
          [person, surajs.chatId, "not_found"],
        ] as const;
        for (const [who, chatId, reason] of refused)
          assert.include(yield* service.clear([who], { chatId }).pipe(Effect.flip), { reason });
        assert.deepStrictEqual(yield* messages(), full);

        // Their own conversation stays theirs to clear after they may no longer write in it.
        yield* sql`UPDATE kin_chat_members SET role = 'guest'
          WHERE chat_id = ${surajs.chatId} AND person_id = ${suraj.personId}`;
        const before = yield* kinRowCounts;
        yield* service.clear([suraj], { chatId: surajs.chatId });
        const after = yield* kinRowCounts;
        assert.deepStrictEqual(
          Object.keys(before).filter((table) => before[table] !== after[table]),
          ["kin_floor_grants", "kin_floor_runs", "kin_messages"],
        );
        assert.strictEqual(after.kin_memory_heads, 1);
        yield* service.clear([person], { chatId: group.chatId });
        yield* service.clear([person], { chatId: chat.chatId });
        assert.deepStrictEqual(yield* messages(), [{ chatId: miras.chatId, n: 1 }]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("chooses only an owner-private chat for host notices", () =>
    Effect.gen(function* () {
      const { person, chat } = yield* seed(true);
      const sql = yield* SqlClient.SqlClient;
      assert.strictEqual(yield* ownerPrivateChat(sql, person.orgId, person.personId), chat.chatId);
      yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
        VALUES ('zoya', ${person.orgId}, 'zoya', 'Zoya', '2026-01-01T00:00:00.000Z', 'member')`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          person_id, role, joined_at, left_at)
        SELECT 'former-' || chat_id, org_id, chat_id, 'person', 'zoya', 'member',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        FROM kin_chats WHERE org_id = ${person.orgId}`;
      yield* sql`UPDATE kin_chats SET shared_at = 1 WHERE org_id = ${person.orgId}`;
      assert.isUndefined(yield* ownerPrivateChat(sql, person.orgId, person.personId));
    }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "shows a doc labelled sensitive since as private to teammates and to shared turns",
    () =>
      Effect.gen(function* () {
        const { repo, service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in, created_at)
        VALUES (${person.orgId}, 'docs', 'Docs', 'D', 1, 0)`;
        yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
          owner_id, sensitive, created_by_kind, origin_key, created_at, updated_at)
        VALUES (${person.orgId}, 'probe-doc', 'docs', 'D-1', 'Secret plan', 'agent', ${agentId},
          0, 'agent', 'probe-doc', 0, 0)`;
        const message = yield* service.send(person, {
          chatId: chat.chatId,
          body: "Look here",
          clientMessageId: "probe-ref",
        });
        const refs = [
          {
            _tag: "doc",
            key: "D-1",
            version: 1,
            section: "pricing",
            title: "Secret plan",
            sectionTitle: "Secret pricing",
          },
        ];
        yield* sql`UPDATE kin_messages SET refs_json = ${JSON.stringify(refs)}
        WHERE message_id = ${message.messageId}`;
        yield* sql`UPDATE kin_records SET sensitive = 1 WHERE record_id = 'probe-doc'`;
        const page = { chatId: chat.chatId, beforeSeq: 999, limit: 100 };
        // The seed's turn is the owner's alone: it sees the doc as it was pointed at.
        assert.include(
          JSON.stringify(yield* service.read(agent, { chatId: chat.chatId })),
          "Secret plan",
        );
        assert.include(JSON.stringify(yield* service.history(agent, page)), "Secret pricing");

        const mate = { ...person, personId: decodeKinPersonId("probe-mate") };
        yield* repo.insertPerson({
          ...mate,
          handle: "probe-mate",
          displayName: "Mate",
          githubLogin: null,
          createdAt: timestamp,
        });
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          person_id, role, joined_at) VALUES ('probe-mate-member', ${person.orgId}, ${chat.chatId},
          'person', ${mate.personId}, 'member', ${timestamp})`;
        yield* sql`UPDATE kin_chats SET shared_at = ${timestamp}, shared_from_seq = 1
        WHERE chat_id = ${chat.chatId}`;
        const backlog = Option.getOrThrow(
          yield* Stream.runHead(service.subscribe(mate, { chatId: chat.chatId })),
        );
        assert.strictEqual(backlog._tag, "backlog");
        // A turn others read gets the same private document a teammate does.
        yield* startAgentWakeup({ orgId: person.orgId, agentId, threadId, message });
        for (const seen of [
          backlog,
          yield* service.history(mate, page),
          yield* service.read(agent, { chatId: chat.chatId }),
          yield* service.history(agent, page),
        ]) {
          assert.include(JSON.stringify(seen), "a private document");
          assert.notInclude(JSON.stringify(seen), "Secret plan");
          assert.notInclude(JSON.stringify(seen), "Secret pricing");
        }
      }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "a chat's first backlog carries an access stamp that moves only when what the reader may open moves",
    () =>
      Effect.gen(function* () {
        const { repo, service, person: rhea, chat } = yield* seed();
        const { orgId } = rhea;
        const sql = yield* SqlClient.SqlClient;
        const zoya = { ...rhea, personId: KinPersonId.make("zoya") };
        const arjun = { ...rhea, personId: KinPersonId.make("arjun") };
        for (const [person, name] of [
          [zoya, "Zoya"],
          [arjun, "Arjun"],
        ] as const)
          yield* repo.insertPerson({
            ...person,
            handle: name.toLowerCase(),
            displayName: name,
            githubLogin: null,
            createdAt: timestamp,
          });
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          person_id, role, joined_at) VALUES ('zoya-member', ${orgId}, ${chat.chatId},
          'person', ${zoya.personId}, 'member', ${timestamp})`;
        yield* sql`UPDATE kin_chats SET shared_at = ${timestamp}, shared_from_seq = 1
          WHERE org_id = ${orgId} AND chat_id = ${chat.chatId}`;
        yield* sql`INSERT INTO kin_registers
          (org_id, register_id, name, key_prefix, built_in, created_at, definition_json) VALUES
          (${orgId}, 'work', 'Work', 'W', 1, 0, '{}'),
          (${orgId}, 'projects', 'Projects', 'P', 1, 0, '{}'),
          (${orgId}, 'clients', 'Clients', 'C', 1, 0, '{}'),
          (${orgId}, 'docs', 'Docs', 'D', 1, 0, '{}'),
          (${orgId}, 'invoices', 'Invoices', 'INV', 1, 0, '{}'),
          (${orgId}, 'orders', 'Orders', 'ORD', 0, 0, '{"fields":[{"key":"number","sensitive":true}]}')`;
        yield* sql`INSERT INTO kin_records
          (org_id, record_id, register_id, key, title, owner_kind, owner_id, created_by_kind,
            origin_key, created_at, updated_at, fields_json, project_id, party_id, team_shared)
          VALUES
          (${orgId}, 'project', 'projects', 'P-1', 'Stage', 'person', ${rhea.personId}, 'person',
            'project', 0, 0, '{}', NULL, 'client', 0),
          (${orgId}, 'client', 'clients', 'C-1', 'Ambermill', 'person', ${rhea.personId}, 'person',
            'client', 0, 0, '{}', NULL, NULL, 0),
          (${orgId}, 'work', 'work', 'W-1', 'Draw the stage', 'person', ${rhea.personId}, 'person',
            'work', 0, 0, '{}', 'project', NULL, 0),
          (${orgId}, 'project-doc', 'docs', 'D-1', 'The stage plan', 'person', ${rhea.personId},
            'person', 'project-doc', 0, 0, '{}', 'project', NULL, 0),
          (${orgId}, 'company-doc', 'docs', 'D-2', 'Company calendar', 'person', ${rhea.personId},
            'person', 'company-doc', 0, 0, '{"home":"company"}', NULL, NULL, 0),
          (${orgId}, 'picture', 'docs', 'D-3', 'Stage picture', 'person', ${rhea.personId},
            'person', 'picture:stage', 0, 0, '{}', NULL, NULL, 0),
          (${orgId}, 'order', 'orders', 'ORD-1', 'Stage order', 'person', ${rhea.personId}, 'person',
            'order', 0, 0, '{"number":"ORD/26/001"}', NULL, NULL, 1)`;
        yield* sql`INSERT INTO kin_doc_versions
          (org_id, record_id, version, title, kind, summary, operations_json, actor_kind, via,
            audience, origin_key, created_at)
          VALUES (${orgId}, 'picture', 1, 'Stage picture', 'created', '', '[]', 'agent', 'turn',
            'owner_only', 'picture-version', 0)`;
        yield* sql`INSERT INTO kin_message_attachments (attachment_id, org_id, chat_id, message_id)
          SELECT 'stage-picture', org_id, chat_id, message_id FROM kin_messages
          WHERE org_id = ${orgId} AND chat_id = ${chat.chatId} AND seq = 1`;
        yield* sql`INSERT INTO kin_picture_images (org_id, record_id, version, attachment_id)
          VALUES (${orgId}, 'picture', 1, 'stage-picture')`;
        const open = service.subscribe(zoya, { chatId: chat.chatId, afterSeq: 1 });
        const stampOf = (event: KinChatStreamEvent) => {
          if (event._tag !== "backlog") return assert.fail("Expected a backlog");
          assert.property(event, "accessStamp");
          assert.isString(event.accessStamp);
          return event.accessStamp;
        };
        const stamp = Stream.runHead(open).pipe(Effect.map(Option.getOrThrow), Effect.map(stampOf));
        const events = yield* Stream.toQueue(open, { capacity: "unbounded" });
        const original = stampOf(yield* Queue.take(events));
        assert.strictEqual(yield* stamp, original);

        const ownerStamp = Stream.runHead(
          service.subscribe(rhea, { chatId: chat.chatId, afterSeq: 1 }),
        ).pipe(Effect.map(Option.getOrThrow), Effect.map(stampOf));
        const ownerBefore = yield* ownerStamp;
        yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind,
          owner_id, created_by_kind, origin_key, created_at, updated_at)
          VALUES (${orgId}, 'invoice-40', 'invoices', 'INV-40', 'Tidewater Freight', 'person',
            ${rhea.personId}, 'person', 'invoice-40', 0, 0)`;
        assert.strictEqual(yield* ownerStamp, ownerBefore, "creating INV-40");
        assert.strictEqual(yield* stamp, original, "creating INV-40");

        yield* sql`UPDATE kin_records SET title = 'Tidewater Freight November', state = 'dropped'
          WHERE org_id = ${orgId} AND record_id = 'invoice-40'`;
        assert.strictEqual(yield* ownerStamp, ownerBefore, "editing INV-40");
        assert.strictEqual(yield* stamp, original, "editing INV-40");

        const personAccess = (personId: KinPersonId, access: "member" | "co_owner") =>
          sql`UPDATE kin_people SET access = ${access}
            WHERE org_id = ${orgId} AND person_id = ${personId}`;
        const recordFields = (recordId: string, fields: object) =>
          sql`UPDATE kin_records SET fields_json = ${JSON.stringify(fields)}
            WHERE org_id = ${orgId} AND record_id = ${recordId}`;
        const recordOwner = (recordId: string, ownerId: KinPersonId) =>
          sql`UPDATE kin_records SET owner_id = ${ownerId}
            WHERE org_id = ${orgId} AND record_id = ${recordId}`;
        const places = (clients: number, docs: number, money: number) =>
          sql`UPDATE kin_people SET sees_clients = ${clients}, sees_docs = ${docs}, sees_money = ${money}
            WHERE org_id = ${orgId} AND person_id = ${zoya.personId}`;
        const teamList = (team: boolean, sensitiveNumber: boolean, teamSince = 0) => {
          const definition = {
            team,
            teamSince,
            sensitive: false,
            payments: true,
            fields: [{ key: "number", sensitive: sensitiveNumber }],
          };
          return sql`UPDATE kin_registers SET definition_json = ${JSON.stringify(definition)}
            WHERE org_id = ${orgId} AND register_id = 'orders'`;
        };
        const sectionSwitch = (id: "clients" | "deals" | "money", on: boolean) =>
          sql`INSERT INTO kin_company_shell (org_id, shell_json, rev, set_at)
            VALUES (${orgId}, ${JSON.stringify([{ id, on }])}, 1, 0)
            ON CONFLICT (org_id) DO UPDATE SET shell_json = excluded.shell_json`;
        const listDefaultLabel = (sensitive: boolean) =>
          sql`UPDATE kin_registers SET definition_json = json_set(definition_json,
            '$.sensitive', json(${JSON.stringify(sensitive)}))
            WHERE org_id = ${orgId} AND register_id = 'orders'`;
        const docLabel = (sensitive: number) =>
          sql`UPDATE kin_records SET sensitive = ${sensitive}
            WHERE org_id = ${orgId} AND record_id = 'company-doc'`;
        const chatAgentRetirement = (retiredAt: string | null) =>
          sql`UPDATE kin_agents SET retired_at = ${retiredAt}
            WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
        const draftFor = (personId: KinPersonId | null) =>
          recordFields("company-doc", { home: "company", draftFor: personId });
        for (const [grant, restore, label] of [
          [
            personAccess(zoya.personId, "co_owner"),
            personAccess(zoya.personId, "member"),
            "owner level",
          ],
          [places(1, 0, 0), places(0, 0, 0), "Clients"],
          [places(0, 1, 0), places(0, 0, 0), "Docs"],
          [places(0, 0, 1), places(0, 0, 0), "Money"],
          [sectionSwitch("clients", false), sectionSwitch("clients", true), "Clients section"],
          [sectionSwitch("deals", false), sectionSwitch("deals", true), "Deals section"],
          [listDefaultLabel(true), listDefaultLabel(false), "list default privacy"],
          [
            recordFields("project", { members: ["person:zoya"] }),
            recordFields("project", {}),
            "project membership",
          ],
          [
            recordOwner("project", zoya.personId),
            recordOwner("project", rhea.personId),
            "project lead",
          ],
          [recordOwner("work", zoya.personId), recordOwner("work", rhea.personId), "task holder"],
          [
            recordFields("work", { alsoOn: ["person:zoya"] }),
            recordFields("work", {}),
            "task teammate",
          ],
          [
            recordFields("work", { attendees: ["person:zoya"] }),
            recordFields("work", {}),
            "task attendee",
          ],
          [draftFor(zoya.personId), draftFor(null), "document draft"],
          [teamList(true, true), teamList(false, true), "team list"],
          [chatAgentRetirement(timestamp), chatAgentRetirement(null), "direct agent chat"],
        ] as const) {
          yield* grant;
          assert.notStrictEqual(yield* stamp, original, label);
          yield* restore;
          assert.strictEqual(yield* stamp, original, label);
        }
        yield* places(0, 1, 0);
        const docs = yield* stamp;
        yield* docLabel(1);
        assert.strictEqual(yield* stamp, docs, "document label");
        yield* docLabel(0);
        assert.strictEqual(yield* stamp, docs);
        yield* places(0, 0, 0);

        yield* teamList(true, true);
        const shared = yield* stamp;
        yield* teamList(true, true, 1);
        assert.notStrictEqual(yield* stamp, shared, "team list cutoff");
        yield* teamList(true, true);
        assert.strictEqual(yield* stamp, shared);
        yield* teamList(true, false);
        assert.notStrictEqual(yield* stamp, shared, "printed number");
        yield* teamList(true, true);
        assert.strictEqual(yield* stamp, shared);
        yield* sectionSwitch("money", false);
        assert.notStrictEqual(yield* stamp, shared, "Money section");
        yield* sectionSwitch("money", true);
        assert.strictEqual(yield* stamp, shared);
        yield* teamList(false, true);

        yield* sql`INSERT INTO kin_chats (org_id, chat_id, kind, last_seq, created_at)
          VALUES (${orgId}, 'stage-group', 'project_group', 0, ${timestamp})`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
          person_id, role, joined_at, joined_seq) VALUES ('zoya-stage', ${orgId}, 'stage-group',
          'person', ${zoya.personId}, 'member', ${timestamp}, 1)`;
        const group = yield* stamp;
        assert.notStrictEqual(group, original, "group chat membership");
        yield* sql`UPDATE kin_chat_members SET joined_seq = 2
          WHERE org_id = ${orgId} AND member_id = 'zoya-stage'`;
        assert.notStrictEqual(yield* stamp, group, "group chat join floor");
        yield* sql`UPDATE kin_chat_members SET left_at = ${timestamp}
          WHERE org_id = ${orgId} AND member_id = 'zoya-stage'`;
        assert.strictEqual(yield* stamp, original, "leaving group chat");

        yield* service.createDirect(zoya, { orgId, agentId });
        assert.strictEqual(yield* stamp, original, "opening a new direct agent chat");
        yield* sql`UPDATE kin_doc_versions SET audience = 'shared'
          WHERE org_id = ${orgId} AND record_id = 'picture' AND version = 1`;
        assert.strictEqual(yield* stamp, original, "editing a picture version");

        yield* personAccess(arjun.personId, "co_owner");
        yield* service.send(rhea, {
          chatId: chat.chatId,
          body: "The stage is ready.",
          clientMessageId: "access-stamp-live",
        });
        const live = yield* Queue.take(events);
        assert.strictEqual(live._tag, "message");
        assert.notProperty(live, "accessStamp");
        assert.strictEqual(yield* stamp, original);
      }).pipe(Effect.provide(layer)),
  );
  it.effect(
    "binds a profile card to its change in the card's own commit; only a tap confirms",
    () =>
      Effect.gen(function* () {
        const { service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const gate = yield* LevelGate.KinLevelGate;
        const changeId = "pc_race";
        yield* proposeChange({
          orgId: person.orgId,
          changeId,
          agentId,
          wakeupId: "probe",
          patch: { bank: { accountNumber: "9999999999" } },
          baseRev: 0,
          now: 0,
        });
        const ask = {
          chatId: chat.chatId,
          clientMessageId: `kin-profile:${changeId}`,
          question: "Change the company profile?",
          detail: "Bank account number: none → 9999999999",
          options: [
            { label: "Confirm", kind: "yes" as const },
            { label: "Cancel", kind: "no" as const },
          ],
        };
        // A bind that fails takes its card with it: no card exists that its change doesn't know.
        yield* gate
          .ask(agent, ask, () => sql`INSERT INTO kin_no_such_table VALUES (1)`.pipe(Effect.asVoid))
          .pipe(Effect.flip);
        const cards = sql`SELECT widget_id FROM kin_widgets WHERE type = 'choice'`;
        assert.deepStrictEqual(yield* cards, []);
        const card = yield* gate.ask(agent, ask, (widget) =>
          attachChangeCard(person.orgId, changeId, widget.widgetId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
        );
        const profile = () =>
          readProfile(person.orgId).pipe(Effect.map((one) => one.bank.accountNumber));
        // A 👍 on the card is not a Confirm.
        assert.include(
          yield* service
            .react(person, { messageId: card.messageId, emoji: "👍", on: true })
            .pipe(Effect.flip),
          { reason: "not_allowed" },
        );
        assert.isNull(yield* profile());
        const company = (yield* RefreshHub.KinRefreshHub).changes(person.orgId).pipe(
          Stream.runHead,
          Effect.map((now) => Option.getOrThrow(now).company),
        );
        assert.strictEqual(yield* company, 0);
        // The owner's first possible tap already finds the change. A tap arrives on an RPC
        // handler, whose context holds none of Kin's services.
        yield* service
          .act(person, {
            widgetId: card.widgetId,
            revision: card.revision,
            actionId: "choose",
            value: "option-1",
            clientActionId: "fast-confirm",
          })
          .pipe(Effect.provideService(RefreshHub.KinRefreshObserver, { touch: () => Effect.void }));
        assert.strictEqual(yield* profile(), "9999999999");
        assert.strictEqual(yield* company, 1);
      }).pipe(Effect.provide(Layer.provideMerge(LevelGate.layer, layer))),
  );

  it.effect(
    "a sections card applies once through the real tap, for the owner and for a co-owner",
    () => {
      let announcements = 0;
      return Effect.gen(function* () {
        const { service, person, agent, chat } = yield* seed();
        const sql = yield* SqlClient.SqlClient;
        const gate = yield* LevelGate.KinLevelGate;
        const coOwner = { ...person, personId: KinPersonId.make("probe-co-owner") };
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
          VALUES (${coOwner.personId}, ${person.orgId}, 'zoya', 'Zoya', ${timestamp}, 'co_owner')`;
        yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind,
            person_id, role, joined_at)
          VALUES ('probe-co-owner-member', ${person.orgId}, ${chat.chatId}, 'person',
            ${coOwner.personId}, 'member', ${timestamp})`;
        const card = (changeId: string, on: boolean) =>
          Effect.gen(function* () {
            const shell = yield* KinShell.get(person.orgId);
            const after = shell.sections.map((one) => (one.id === "deals" ? { ...one, on } : one));
            return yield* gate.ask(
              agent,
              {
                chatId: chat.chatId,
                clientMessageId: `kin-shell:${changeId}`,
                question: "Change how Avalon Flow is set up for this company?",
                detail: on ? "Turn on Deals" : "Turn off Deals",
                options: [
                  { label: "Confirm", kind: "yes" as const },
                  { label: "Cancel", kind: "no" as const },
                ],
              },
              (widget) =>
                bindShellChange({
                  orgId: person.orgId,
                  changeId,
                  agentId,
                  wakeupId: "probe",
                  before: shell.sections,
                  after,
                  baseRev: shell.rev,
                  widgetId: widget.widgetId,
                  now: 0,
                }).pipe(Effect.asVoid, Effect.provideService(SqlClient.SqlClient, sql)),
            );
          });
        const tap = (
          who: typeof person,
          widget: { widgetId: KinWidgetId; revision: number },
          id: string,
        ) =>
          service
            .act(who, {
              widgetId: widget.widgetId,
              revision: widget.revision,
              actionId: "choose",
              value: "option-1",
              clientActionId: id,
            })
            .pipe(
              Effect.provideService(RefreshHub.KinRefreshObserver, { touch: () => Effect.void }),
            );
        // Two Confirms at once: one applies, the other finds the card answered.
        const off = yield* card("sc_probe_off", false);
        const taps = yield* Effect.forEach(
          [
            [person, "tap-a"],
            [coOwner, "tap-b"],
          ] as const,
          ([who, id]) => Effect.exit(tap(who, off, id)),
          { concurrency: "unbounded" },
        );
        assert.strictEqual(taps.filter(Exit.isSuccess).length, 1);
        const once = yield* KinShell.get(person.orgId);
        assert.strictEqual(once.rev, 1);
        assert.strictEqual(announcements, 1);
        assert.isFalse(once.sections.find((one) => one.id === "deals")!.on);
        // A co-owner's Confirm applies too.
        yield* tap(coOwner, yield* card("sc_probe_on", true), "tap-c");
        const back = yield* KinShell.get(person.orgId);
        assert.strictEqual(back.rev, 2);
        assert.strictEqual(announcements, 2);
        assert.isTrue(back.sections.find((one) => one.id === "deals")!.on);
      }).pipe(
        Effect.provide(Layer.provideMerge(LevelGate.layer, layer)),
        Effect.provideService(RefreshHub.KinWorkRefresh, () =>
          Effect.sync(() => {
            announcements += 1;
          }),
        ),
      );
    },
  );

  it.effect(
    "a screen too far behind ends, and resuming from its cursor brings what it missed",
    () =>
      Effect.gen(function* () {
        const { service, person, chat } = yield* seed();
        const hub = yield* Hub.KinChatHub;
        const pull = yield* Stream.toPull(service.subscribe(person, { chatId: chat.chatId }));
        const [opened] = yield* pull;
        assert.strictEqual(opened?._tag, "backlog");
        if (opened?._tag !== "backlog") return;
        const sent = [];
        for (const n of [1, 2, 3])
          sent.push(
            yield* service.send(person, {
              chatId: chat.chatId,
              body: `Owner note ${n}`,
              clientMessageId: `behind-${n}`,
            }),
          );
        // Ten thousand more wait on a screen that reads none of them.
        for (let seq = 0; seq < 10_000; seq += 1)
          yield* hub.publish({
            type: "read.updated",
            orgId: person.orgId,
            chatId: chat.chatId,
            memberId: decodeKinMemberId("behind-reader"),
            seq,
          });
        const ended = yield* Effect.exit(pull);
        assert.isTrue(Exit.isFailure(ended), "the screen ends");
        assert.include(JSON.stringify(ended), "unavailable");
        const resumed = yield* Stream.runHead(
          service.subscribe(person, {
            chatId: chat.chatId,
            afterSeq: opened.lastSeq,
            afterChangeSeq: opened.lastChangeSeq,
          }),
        ).pipe(Effect.map(Option.getOrThrow));
        assert.strictEqual(resumed._tag, "backlog");
        if (resumed._tag !== "backlog") return;
        assert.deepStrictEqual(
          resumed.messages.map((message) => message.messageId),
          sent.map((message) => message.messageId),
        );
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

it.effect("a reply in the chat does not settle a one-ask waiting row", () =>
  Effect.gen(function* () {
    const { person, service, repo, agent, chat } = yield* seed();
    const card = yield* service.ask(agent, {
      chatId: chat.chatId,
      clientMessageId: "ask-reply-fence",
      question: "Which day works?",
      options: [{ label: "Monday" }, { label: "Tuesday" }],
    });
    const sql = yield* SqlClient.SqlClient;
    const askId = "ASK-1";
    yield* sql`UPDATE kin_widgets SET state_json = json_set(state_json, '$.askId', ${askId})
      WHERE org_id = ${person.orgId} AND widget_id = ${card.widgetId}`;
    yield* TestClock.adjust("2 days");
    yield* service.send(person, {
      chatId: chat.chatId,
      clientMessageId: "reply-to-ask",
      body: "Tuesday would work.",
    });
    const waiting = yield* repo.listOpenWaiting(person);
    assert.isTrue(waiting.some((row) => row.widgetId === card.widgetId));
  }).pipe(Effect.provide(layer)),
);
