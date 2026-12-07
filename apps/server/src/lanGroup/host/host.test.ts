// @effect-diagnostics nodeBuiltinImport:off - The tests talk to the group port as a browser or a stranger would.
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { WebSocket as NodeWebSocket } from "@effect/platform-node/NodeWS";
import { assert, expect, it } from "@effect/vitest";
import {
  type LanGroupAiRef,
  type LanGroupCommand,
  LanGroupError,
  LanGroupId,
  type LanGroupJob,
  LanGroupMemberId,
  LanGroupRequestId,
  type LanGroupStreamItem,
  type LanGroupTask,
  LanGroupTaskId,
  LAN_GROUP_ATTACHMENT_MAX_BYTES,
  LAN_GROUP_ATTACHMENTS_TOTAL_MAX_BYTES,
  LAN_GROUP_HOST_PREFIX,
  LAN_GROUP_LOCAL_ATTACHMENT_PATH,
  LanGroupAttachmentId,
  formatLanGroupInviteUrl,
  lanGroupJobId,
  lanGroupSessionCookieName,
  parseLanGroupInviteUrl,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest } from "effect/http";
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import {
  LanGroupAiChat,
  type LanGroupJobEvent,
  LanGroupJobRequests,
  LanGroupJobs,
  LanGroupPersonalAi,
  LanGroupTaskChanges,
} from "../ports/LanGroupAi.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupClient } from "../ports/LanGroupClient.ts";
import * as LanGroupUplink from "../ports/LanGroupUplink.ts";
import { LanGroupPort, LanGroupPortOptions } from "./GroupPort.ts";
import { EVENT_LOG_KEEP, LanGroupHostStore } from "./HostStore.ts";
import { layerBus, layerHost } from "./layer.ts";
import { isLanAddress } from "./network.ts";
import {
  certificateFingerprint,
  certificateIpAddresses,
  generatePrivateKeyPem,
  pinnedConnection,
  signCertificate,
} from "./tls.ts";

type AiPorts =
  | LanGroupJobs
  | LanGroupAiChat
  | LanGroupPersonalAi
  | LanGroupJobRequests
  | LanGroupTaskChanges;

const layerJobRequests = Layer.succeed(
  LanGroupJobRequests,
  LanGroupJobRequests.of({
    handleCommand: () => Effect.succeed({}),
    list: () => Effect.succeed([]),
    onHumanMessage: () => Effect.void,
  }),
);

const layerTaskChanges = Layer.succeed(
  LanGroupTaskChanges,
  LanGroupTaskChanges.of({
    handleCommand: () => Effect.succeed({}),
    list: () => Effect.succeed([]),
  }),
);

/** The AI and board lines, stubbed so the host is tested on its own. */
const layerAi = Layer.mergeAll(
  layerJobRequests,
  layerTaskChanges,
  Layer.succeed(
    LanGroupJobs,
    LanGroupJobs.of({
      offerReady: () => Effect.void,
      resendPending: () => Effect.void,
      handleCommand: () => Effect.succeed({}),
      receive: () => Effect.void,
    }),
  ),
  Layer.succeed(LanGroupAiChat, LanGroupAiChat.of({ onHumanMessage: () => Effect.void })),
  Layer.succeed(
    LanGroupPersonalAi,
    LanGroupPersonalAi.of({
      subscribe: () => Stream.empty,
      update: () => Effect.die("unused"),
      decide: () => Effect.die("unused"),
      answer: () => Effect.die("unused"),
      offered: () => Effect.succeed(false),
    }),
  ),
);
const layerBoard = Layer.mock(LanGroupBoard)({
  snapshot: () => Effect.succeed({ tasks: [], drafts: [] }),
  readyAiTasks: () => Effect.succeed([]),
});

interface NodeFakes {
  readonly ai?: Layer.Layer<AiPorts>;
  readonly board?: Layer.Layer<LanGroupBoard>;
}

/**
 * One T3 server's LAN group services as ../layer.ts assembles them, with a database and secret
 * store of its own. `fakes` replace the AI and board lines' skeletons.
 */
const layerNode = (prefix: string, fakes: NodeFakes = {}) =>
  layerHost.pipe(
    Layer.provideMerge(fakes.ai ?? layerAi),
    Layer.provideMerge(fakes.board ?? layerBoard),
    Layer.provideMerge(layerBus),
    Layer.provideMerge(LanGroupUplink.layer),
    Layer.provide(Layer.succeed(LanGroupPortOptions, { port: 0, advertiseHost: "127.0.0.1" })),
    Layer.provide(Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone })),
    Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer)),
    Layer.fresh,
  );

const buildNode = Effect.fn("test.buildNode")(function* (prefix: string, fakes?: NodeFakes) {
  const context = yield* Layer.build(layerNode(prefix, fakes));
  return {
    client: Context.get(context, LanGroupClient),
    bus: Context.get(context, LanGroupBus),
    store: Context.get(context, LanGroupHostStore),
    port: Context.get(context, LanGroupPort),
    uplink: Context.get(context, LanGroupUplink.LanGroupUplink),
    sql: Context.get(context, SqlClient.SqlClient),
    secrets: Context.get(context, ServerSecretStore.ServerSecretStore),
    config: Context.get(context, ServerConfig.ServerConfig),
  };
});

/** A board whose tasks the test sets; only what the host reads of it. */
const layerBoardWith = (tasks: Ref.Ref<ReadonlyArray<LanGroupTask>>) =>
  Layer.mock(LanGroupBoard)({
    snapshot: () => Ref.get(tasks).pipe(Effect.map((current) => ({ tasks: current, drafts: [] }))),
  });

const aiTaskInProgress = (
  groupId: LanGroupId,
  memberId: LanGroupMemberId,
  requestedBy: LanGroupMemberId,
): LanGroupTask => ({
  id: LanGroupTaskId.make("task-in-progress"),
  groupId,
  requirement: null,
  draftId: null,
  title: "Add Excel export",
  details: "",
  acceptanceCriteria: [],
  kind: "work",
  assignee: { type: "member-ai", memberId },
  waitsOn: [],
  reviews: [],
  column: "doing",
  requestedBy,
  round: 0,
  returnReason: null,
  progress: null,
  sourceMessageId: null,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
  completedAt: null,
});

/** The main T3 server's own auth on the host's secret store, as on the same machine. */
const mainServerAuth = (host: Node) =>
  Layer.build(
    EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, host.secrets)),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(Layer.succeed(ServerConfig.ServerConfig, host.config)),
      Layer.provide(Layer.mergeAll(NodeServices.layer, PlatformCrypto.layer)),
    ),
  ).pipe(Effect.map((context) => Context.get(context, EnvironmentAuth.EnvironmentAuth)));

const bearerRequest = (token: string) =>
  HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1/api/auth/session", {
      headers: { authorization: `Bearer ${token}` },
    }),
  );

/** A TLS server with a certificate of its own that counts the HTTP requests reaching it. */
const countingTlsServer = Effect.gen(function* () {
  const keyPem = generatePrivateKeyPem();
  const certPem = signCertificate({
    privateKeyPem: keyPem,
    ipAddresses: ["127.0.0.1"],
    dnsNames: ["localhost"],
    serial: NodeCrypto.randomBytes(16),
    now: yield* DateTime.now,
  });
  const requests = { count: 0 };
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttps.Server>((resume) => {
      const created = NodeHttps.createServer(
        { key: keyPem, cert: certPem },
        (_request, response) => {
          requests.count += 1;
          response.writeHead(404, { connection: "close" }).end();
        },
      );
      created.listen(0, "127.0.0.1", () => resume(Effect.succeed(created)));
    }),
    (created) =>
      Effect.callback<void>((resume) => {
        created.closeAllConnections();
        created.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `https://127.0.0.1:${port}`,
    fingerprint: certificateFingerprint(certPem),
    requests,
  };
});

interface Frame {
  readonly data?: string;
  readonly closed?: number;
}

/** The raw event socket, as a browser page opens it. */
const openEvents = Effect.fn("test.openEvents")(function* (
  url: string,
  headers: Record<string, string>,
) {
  const frames = yield* Queue.unbounded<Frame>();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const socket = new NodeWebSocket(url, { headers, rejectUnauthorized: false });
      socket.on("message", (data) => Queue.offerUnsafe(frames, { data: String(data) }));
      socket.on("close", (code) => Queue.offerUnsafe(frames, { closed: code }));
      socket.on("error", () => undefined);
      return socket;
    }),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  return frames;
});

/** AI ports that record the job events reaching this machine and offer its AI. */
const layerRecordingAi = (received: Queue.Queue<LanGroupJobEvent>) =>
  Layer.mergeAll(
    layerJobRequests,
    layerTaskChanges,
    Layer.succeed(
      LanGroupJobs,
      LanGroupJobs.of({
        offerReady: () => Effect.void,
        resendPending: () => Effect.void,
        handleCommand: () => Effect.succeed({}),
        receive: (_groupId, event) => Queue.offer(received, event).pipe(Effect.asVoid),
      }),
    ),
    Layer.succeed(LanGroupAiChat, LanGroupAiChat.of({ onHumanMessage: () => Effect.void })),
    Layer.succeed(
      LanGroupPersonalAi,
      LanGroupPersonalAi.of({
        subscribe: () => Stream.empty,
        update: () => Effect.die("unused"),
        decide: () => Effect.die("unused"),
        answer: () => Effect.die("unused"),
        offered: () => Effect.succeed(true),
      }),
    ),
  );
type Node = Effect.Success<ReturnType<typeof buildNode>>;

let requestCounter = 0;
const send = (node: Node, groupId: LanGroupId, command: LanGroupCommand, requestId?: string) =>
  node.client.command({
    groupId,
    requestId: LanGroupRequestId.make(requestId ?? `test-${(requestCounter += 1)}`),
    command,
  });
const say = (node: Node, groupId: LanGroupId, text: string) =>
  send(node, groupId, { type: "message.send", text, mentions: [], replyTo: null });

const collect = Effect.fn("test.collect")(function* <A, E>(stream: Stream.Stream<A, E>) {
  const queue = yield* Queue.unbounded<A>();
  yield* stream.pipe(
    Stream.runForEach((item) => Queue.offer(queue, item)),
    Effect.forkScoped,
  );
  return queue;
});

const waitFor = <A>(queue: Queue.Queue<A>, label: string, predicate: (item: A) => boolean) =>
  Effect.gen(function* () {
    while (true) {
      const item = yield* Queue.take(queue);
      if (predicate(item)) return item;
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(15),
      orElse: () => Effect.die(new Error(`timed out waiting for ${label}`)),
    }),
  );

const messageWith = (text: string) => (item: LanGroupStreamItem) =>
  item.type === "event" &&
  item.envelope.event.type === "message.upserted" &&
  item.envelope.event.message.text === text;

interface RawResponse {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly body: string;
}

/** A plain HTTPS request that trusts any certificate, as a browser after "continue" does. */
const raw = (
  url: string,
  init: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
) =>
  Effect.callback<RawResponse>((resume) => {
    const request = NodeHttps.request(
      url,
      { method: init.method ?? "GET", headers: init.headers, rejectUnauthorized: false },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () =>
          resume(
            Effect.succeed({ status: response.statusCode ?? 0, headers: response.headers, body }),
          ),
        );
      },
    );
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resume(Effect.succeed({ status: 101, headers: response.headers, body: "" }));
    });
    request.on("error", (error) => resume(Effect.die(error)));
    request.end(init.body);
  });

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A file whose bytes start as a PNG's do, `size` bytes after the signature. */
const pngBase64 = (size = 64) =>
  Buffer.concat([Buffer.from(PNG_SIGNATURE), NodeCrypto.randomBytes(size)]).toString("base64");
const chatFile = (name: string, mimeType: string, base64: string) => ({
  type: "attachment.upload" as const,
  name,
  mimeType,
  base64,
  purpose: "message" as const,
});

const toJson = (value: unknown) => JSON.stringify(value);
const fromJson = (text: string): unknown => JSON.parse(text);

const withNodes = <A, E>(
  body: (nodes: {
    readonly host: Node;
    readonly member: Node;
    readonly groupId: LanGroupId;
    readonly invite: string;
    readonly origin: string;
  }) => Effect.Effect<A, E, Scope.Scope>,
  fakes: { readonly host?: NodeFakes; readonly member?: NodeFakes } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* buildNode("t3-lan-host-", fakes.host);
      const member = yield* buildNode("t3-lan-member-", fakes.member);
      const { groupId } = yield* host.client.create({
        name: "Export team",
        ownerName: "Zhang San",
      });
      const invite = yield* host.port.inviteUrl(groupId);
      assert.isNotNull(invite);
      const parts = parseLanGroupInviteUrl(invite!);
      assert.isNotNull(parts);
      return yield* body({ host, member, groupId, invite: invite!, origin: parts!.hostUrl });
    }),
  );

const joinMember = (member: Node, invite: string, name = "Li Si") =>
  member.client.join({ inviteUrl: invite, name });

const memberCredential = (member: Node, groupId: LanGroupId) =>
  member.sql<{ credential: string; member_id: string }>`
    SELECT credential, member_id FROM lan_group_links WHERE group_id = ${groupId}
  `.pipe(Effect.map((rows) => rows[0]!));

it.live("a desktop member joins over the pinned TLS port and messages flow both ways", () =>
  withNodes(({ host, member, groupId, invite }) =>
    Effect.gen(function* () {
      const joined = yield* joinMember(member, invite);
      expect(joined.groupId).toBe(groupId);

      const hostItems = yield* collect(host.client.subscribe({ groupId }));
      const memberItems = yield* collect(member.client.subscribe({ groupId }));
      yield* waitFor(
        memberItems,
        "member connected",
        (item) => item.type === "connection" && item.state === "connected",
      );
      const hostSnapshot = yield* waitFor(
        hostItems,
        "host snapshot",
        (item) => item.type === "snapshot",
      );
      assert(hostSnapshot.type === "snapshot");
      // The owner sees the join as a system message with its card, and the member in the list.
      expect(hostSnapshot.snapshot.messages.map((message) => message.card?.type)).toContain(
        "member-event",
      );
      expect(hostSnapshot.snapshot.members.map((m) => m.name).toSorted()).toEqual([
        "Li Si",
        "Zhang San",
      ]);
      expect(hostSnapshot.snapshot.inviteUrl).toBe(invite);

      yield* say(host, groupId, "Morning, Li Si");
      yield* waitFor(
        memberItems,
        "the owner's message on the member",
        messageWith("Morning, Li Si"),
      );

      const owner = yield* host.bus.ownerMemberId(groupId);
      yield* send(member, groupId, {
        type: "message.send",
        text: "Hi, Zhang San",
        mentions: [{ type: "member", memberId: owner }],
        replyTo: null,
      });
      yield* waitFor(hostItems, "the member's message on the host", messageWith("Hi, Zhang San"));

      // The member shows as online, and the owner's list counts the @ to them.
      const members = yield* host.bus.listMembers(groupId);
      expect(members.find((m) => m.name === "Li Si")?.online).toBe(true);
      const list = yield* host.client.list().pipe(Stream.runHead);
      const summary = Option.getOrThrow(list).groups[0]!;
      expect(summary).toMatchObject({
        groupId,
        role: "owner",
        connection: "connected",
        mentions: 1,
      });
      // History up to the member's own join starts read; the owner's message is new.
      const memberList = yield* waitFor(
        yield* collect(member.client.list()),
        "the member's list",
        (value) => value.groups[0]?.unread === 1,
      );
      expect(memberList.groups[0]).toMatchObject({
        groupId,
        role: "member",
        connection: "connected",
      });
    }),
  ),
);

it.live("a dropped connection catches up on what it missed", () =>
  withNodes(({ host, member, groupId, invite }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const memberItems = yield* collect(member.client.subscribe({ groupId }));
      yield* waitFor(
        memberItems,
        "connected",
        (item) => item.type === "connection" && item.state === "connected",
      );
      const { member_id } = yield* memberCredential(member, groupId);

      yield* host.port.disconnect(groupId, LanGroupMemberId.make(member_id));
      // Written while the member is away: only the catch-up can bring these.
      yield* say(host, groupId, "missed 1");
      yield* say(host, groupId, "missed 2");
      yield* say(host, groupId, "missed 3");

      yield* waitFor(
        memberItems,
        "reconnecting",
        (item) => item.type === "connection" && item.state === "reconnecting",
      );
      const seen: Array<number> = [];
      for (const text of ["missed 1", "missed 2", "missed 3"]) {
        const item = yield* waitFor(memberItems, text, messageWith(text));
        if (item.type === "event") seen.push(item.envelope.seq);
      }
      expect(seen).toEqual(seen.toSorted((a, b) => a - b));
      // A new subscriber starts from the member's own copy, which has all three.
      const again = yield* collect(member.client.subscribe({ groupId }));
      const snapshot = yield* waitFor(again, "snapshot", (item) => item.type === "snapshot");
      assert(snapshot.type === "snapshot");
      expect(snapshot.snapshot.messages.map((message) => message.text)).toEqual(
        expect.arrayContaining(["missed 1", "missed 2", "missed 3"]),
      );
    }),
  ),
);

it.live("a removed member is refused at once and told so", () =>
  withNodes(({ host, member, groupId, invite, origin }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const memberItems = yield* collect(member.client.subscribe({ groupId }));
      yield* waitFor(
        memberItems,
        "connected",
        (item) => item.type === "connection" && item.state === "connected",
      );
      const { credential, member_id } = yield* memberCredential(member, groupId);
      const memberId = LanGroupMemberId.make(member_id);

      // Members cannot remove others or renew the link.
      const refused = yield* send(member, groupId, { type: "invite.renew" }).pipe(Effect.flip);
      expect(refused.code).toBe("forbidden");

      yield* send(host, groupId, { type: "member.remove", memberId });
      const snapshot = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/snapshot`, {
        headers: { authorization: `Bearer ${credential}` },
      });
      expect(snapshot.status).toBe(401);
      const command = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/command`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: toJson({ requestId: "after-removal", command: { type: "read.mark", seq: 1 } }),
      });
      expect(command.status).toBe(401);

      yield* waitFor(
        memberItems,
        "you.removed",
        (item) => item.type === "event" && item.envelope.event.type === "you.removed",
      );
      yield* waitFor(
        yield* collect(member.client.list()),
        "the group gone from the member's list",
        (value) => value.groups.length === 0,
      );
      expect((yield* host.bus.listMembers(groupId)).map((m) => m.name)).toEqual(["Zhang San"]);
      const removedCard = yield* host.bus.findMessageByCard(groupId, {
        type: "member-event",
        event: "removed",
        memberId,
      });
      expect(removedCard?.text).toBe("Li Si was removed");
    }),
  ),
);

it.live("a group credential reaches only the group protocol, and the main port refuses it", () =>
  withNodes(({ host, member, groupId, invite, origin }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const { credential } = yield* memberCredential(member, groupId);
      const bearer = { authorization: `Bearer ${credential}` };
      for (const path of [
        "/api/auth/session",
        "/api/orchestration/snapshot",
        "/.well-known/t3/environment",
        "/mcp",
        "/attachments/anything",
        `${LAN_GROUP_HOST_PREFIX}/unknown`,
      ]) {
        const response = yield* raw(`${origin}${path}`, { headers: bearer });
        expect([path, response.status]).toEqual([path, 404]);
      }
      const post = yield* raw(`${origin}/api/orchestration/dispatch`, {
        method: "POST",
        headers: { ...bearer, "content-type": "application/json" },
        body: "{}",
      });
      expect(post.status).toBe(404);
      const socket = yield* raw(`${origin}/ws`, {
        headers: {
          ...bearer,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": NodeCrypto.randomBytes(16).toString("base64"),
        },
      });
      expect(socket.status).toBe(404);
      // The browser pages are there, without a credential.
      const page = yield* raw(`${origin}/`);
      expect([page.status, page.headers.location]).toEqual([302, "/lan-group/app"]);

      // The main T3 port's auth, on the same machine's secrets, takes its own sessions only.
      const mainAuth = yield* mainServerAuth(host);
      const refused = yield* mainAuth
        .authenticateHttpRequest(bearerRequest(credential))
        .pipe(Effect.flip);
      expect(refused._tag).toBe("ServerAuthInvalidCredentialError");
      const session = yield* mainAuth.issueSession();
      const accepted = yield* mainAuth.authenticateHttpRequest(bearerRequest(session.token));
      expect(accepted.sessionId).toBe(session.sessionId);
    }),
  ),
);

it.live("a wrong certificate fingerprint refuses to join before sending the code", () =>
  withNodes(({ host, member, groupId, invite }) =>
    Effect.gen(function* () {
      const forged = invite.replace(/fp=[0-9a-f]{64}/, `fp=${"0".repeat(64)}`);
      expect(forged).not.toBe(invite);
      const error = yield* joinMember(member, forged).pipe(Effect.flip);
      expect(error.code).toBe("forbidden");
      expect((yield* host.bus.listMembers(groupId)).length).toBe(1);
      const list = yield* member.client.list().pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(list.groups).toEqual([]);
    }),
  ),
);

it.live("a TLS peer that is not the pinned one, or not on the LAN, receives no HTTP request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* countingTlsServer;
      const member = yield* buildNode("t3-lan-pin-");
      const inviteTo = (certFingerprint: string) =>
        formatLanGroupInviteUrl({ hostUrl: peer.url, code: "some-code", certFingerprint });
      const wrong = yield* member.client
        .join({ inviteUrl: inviteTo("0".repeat(64)), name: "Li Si" })
        .pipe(Effect.flip);
      expect([wrong.code, peer.requests.count]).toEqual(["forbidden", 0]);

      // The right pin, but the peer counts as off the LAN: refused before any request.
      const offLan = pinnedConnection(peer.fingerprint, { isAllowedPeer: () => false });
      const refused = yield* Effect.callback<Error>((resume) => {
        const request = NodeHttps.request(`${peer.url}/lan-group/v1/join`, {
          method: "POST",
          createConnection: offLan.createConnection,
        });
        request.on("error", (error) => resume(Effect.succeed(error)));
        request.end("{}");
      });
      expect(refused.message).toMatch(/local network/);
      expect(peer.requests.count).toBe(0);

      // The same peer with its real pin does get the request, so the count is real.
      yield* member.client
        .join({ inviteUrl: inviteTo(peer.fingerprint), name: "Li Si" })
        .pipe(Effect.flip);
      expect(peer.requests.count).toBe(1);
    }),
  ),
);

it.live("a peer that never finishes the TLS handshake times out and its socket is closed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const closed = yield* Queue.unbounded<void>();
      const silent = yield* Effect.acquireRelease(
        Effect.callback<NodeNet.Server>((resume) => {
          // Reads and answers nothing, so it notices when the client hangs up.
          const server = NodeNet.createServer((socket) => {
            socket.resume();
            socket.on("close", () => Queue.offerUnsafe(closed, undefined));
          });
          server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
        }),
        (server) =>
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          }),
      );
      const address = silent.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      const pinned = pinnedConnection("0".repeat(64), { handshakeTimeoutMs: 200 });
      const error = yield* Effect.callback<Error>((resume) => {
        const request = NodeHttps.request(`https://127.0.0.1:${port}/`, {
          createConnection: pinned.createConnection,
        });
        request.on("error", (failure) => resume(Effect.succeed(failure)));
        request.end();
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(10),
          orElse: () => Effect.die(new Error("the handshake never timed out")),
        }),
      );
      expect(error.message).toMatch(/did not finish/);
      yield* waitFor(closed, "the silent peer's socket to close", () => true);
    }),
  ),
);

it.effect("only loopback, RFC 1918 and IPv6 local addresses count as the LAN", () =>
  Effect.sync(() => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.9",
      "172.31.255.1",
      "192.168.1.20",
      "::ffff:192.168.1.20",
      "::1",
      "fd12:3456::1",
      "fe80::1%eth0",
    ]) {
      expect([address, isLanAddress(address)]).toEqual([address, true]);
    }
    for (const address of [
      "100.64.0.1",
      "100.100.100.100",
      "169.254.1.1",
      "172.32.0.1",
      "8.8.8.8",
      "2001:db8::1",
      "fc::1",
      undefined,
    ]) {
      expect([address, isLanAddress(address)]).toEqual([address, false]);
    }
  }),
);

it.live("a browser join sets a strict session cookie, and writes need the group's origin", () =>
  withNodes(({ host, groupId, invite, origin }) =>
    Effect.gen(function* () {
      const code = parseLanGroupInviteUrl(invite)!.code;
      const joined = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/join`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: toJson({ inviteCode: code, name: "Xiao Wang", client: "browser", offersAi: true }),
      });
      expect(joined.status).toBe(200);
      const result = fromJson(joined.body) as { credential: string; memberId: string };
      expect(result.credential).toBe("");
      const setCookie = joined.headers["set-cookie"]?.[0] ?? "";
      expect(setCookie.startsWith(`${lanGroupSessionCookieName(groupId)}=`)).toBe(true);
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/Secure/i);
      expect(setCookie).toMatch(/SameSite=Strict/i);
      expect(setCookie).toMatch(new RegExp(`Path=${LAN_GROUP_HOST_PREFIX}`));
      const cookie = setCookie.split(";", 1)[0]!;

      const snapshot = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/snapshot`, {
        headers: { cookie },
      });
      expect(snapshot.status).toBe(200);
      expect(fromJson(snapshot.body)).toMatchObject({ me: result.memberId, inviteUrl: null });
      // A browser runs no AI, whatever it said when joining.
      const browserMember = (yield* host.bus.listMembers(groupId)).find(
        (m) => m.name === "Xiao Wang",
      );
      expect(browserMember).toMatchObject({ client: "browser", ai: null });

      const message = (requestId: string) =>
        toJson({
          requestId,
          command: { type: "message.send", text: "from the browser", mentions: [], replyTo: null },
        });
      const sameSite = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/command`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: message("b1"),
      });
      expect(sameSite.status).toBe(200);
      const otherSite = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/command`, {
        method: "POST",
        headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
        body: message("b2"),
      });
      expect(otherSite.status).toBe(403);
      const noOrigin = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/command`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: message("b3"),
      });
      expect(noOrigin.status).toBe(403);
      const presence = yield* raw(`${origin}${LAN_GROUP_HOST_PREFIX}/command`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: toJson({
          requestId: "b4",
          command: { type: "ai.presence", offered: true, status: "idle" },
        }),
      });
      expect(presence.status).toBe(403);
    }),
  ),
);

it.live("a repeated request id answers with the first result and runs once", () =>
  withNodes(({ host, member, groupId, invite }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const command: LanGroupCommand = {
        type: "message.send",
        text: "only once",
        mentions: [],
        replyTo: null,
      };
      const [first, second] = yield* Effect.all(
        [send(member, groupId, command, "same"), send(member, groupId, command, "same")],
        { concurrency: 2 },
      );
      const third = yield* send(member, groupId, command, "same");
      expect(first.messageId).toBeDefined();
      expect(second.messageId).toBe(first.messageId);
      expect(third.messageId).toBe(first.messageId);
      const view = yield* host.store.view(groupId, yield* host.bus.ownerMemberId(groupId));
      expect(view.messages.filter((message) => message.text === "only once")).toHaveLength(1);
    }),
  ),
);

it.live("a renewed invite stops the old link, and a link works for several people", () =>
  withNodes(({ host, member, groupId, invite, origin }) =>
    Effect.gen(function* () {
      const code = parseLanGroupInviteUrl(invite)!.code;
      const join = (inviteCode: string, name: string) =>
        raw(`${origin}${LAN_GROUP_HOST_PREFIX}/join`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: toJson({ inviteCode, name, client: "desktop", offersAi: false }),
        });
      expect((yield* join(code, "First")).status).toBe(200);
      expect((yield* join(code, "Second")).status).toBe(200);
      const renewed = yield* send(host, groupId, { type: "invite.renew" });
      expect(renewed.inviteUrl).toBeDefined();
      expect(renewed.inviteUrl).not.toBe(invite);
      expect((yield* join(code, "Too late")).status).toBe(403);
      yield* joinMember(member, renewed.inviteUrl!);
      expect((yield* host.bus.listMembers(groupId)).map((m) => m.name)).toEqual([
        "Zhang San",
        "First",
        "Second",
        "Li Si",
      ]);
    }),
  ),
);

it.live("leaving tells the group and forgets it on this machine", () =>
  withNodes(({ host, member, groupId, invite }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const { member_id } = yield* memberCredential(member, groupId);
      yield* member.client.leave({ groupId });
      expect((yield* host.bus.listMembers(groupId)).map((m) => m.name)).toEqual(["Zhang San"]);
      const left = yield* host.bus.findMessageByCard(groupId, {
        type: "member-event",
        event: "left",
        memberId: LanGroupMemberId.make(member_id),
      });
      expect(left?.text).toBe("Li Si left the group");
      const list = yield* member.client.list().pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      expect(list.groups).toEqual([]);
      // The owner cannot leave the group it hosts.
      expect((yield* host.client.leave({ groupId }).pipe(Effect.flip)).code).toBe("invalid");
    }),
  ),
);

it.live(
  "job events reach the machine that runs the AI, and both uplink routes reach the group",
  () =>
    Effect.gen(function* () {
      const hostJobs = yield* Queue.unbounded<LanGroupJobEvent>();
      const memberJobs = yield* Queue.unbounded<LanGroupJobEvent>();
      const hostTasks = yield* Ref.make<ReadonlyArray<LanGroupTask>>([]);
      return yield* withNodes(
        ({ host, member, groupId, invite, origin }) =>
          Effect.gen(function* () {
            yield* joinMember(member, invite);
            const memberItems = yield* collect(member.client.subscribe({ groupId }));
            yield* waitFor(
              memberItems,
              "connected",
              (item) => item.type === "connection" && item.state === "connected",
            );
            const memberId = LanGroupMemberId.make(
              (yield* memberCredential(member, groupId)).member_id,
            );
            const owner = yield* host.bus.ownerMemberId(groupId);
            const aiOf = (id: LanGroupMemberId) =>
              host.bus
                .listMembers(groupId)
                .pipe(Effect.map((members) => members.find((m) => m.id === id)?.ai));
            // The member's machine said on joining that it offers its AI.
            expect(yield* aiOf(memberId)).toEqual({ status: "idle" });

            const offeredAt = DateTime.formatIso(yield* DateTime.now);
            const job = (ai: LanGroupAiRef, taskId: string): LanGroupJob => ({
              id: lanGroupJobId(LanGroupTaskId.make(taskId), 0),
              groupId,
              groupName: "Export team",
              taskId: LanGroupTaskId.make(taskId),
              round: 0,
              ai,
              requestedBy: { memberId: owner, name: "Zhang San" },
              task: {
                title: "Add Excel export",
                details: "",
                acceptanceCriteria: [],
                requirement: null,
              },
              returnReason: null,
              baseBranch: null,
              offeredAt,
            });
            yield* host.bus.publish(
              groupId,
              { type: "job.offered", job: job({ type: "member-ai", memberId }, "task-1") },
              { to: memberId },
            );
            const onMember = yield* waitFor(memberJobs, "the member's job", () => true);
            expect(onMember).toMatchObject({ type: "job.offered", job: { taskId: "task-1" } });
            yield* host.bus.publish(
              groupId,
              { type: "job.offered", job: job({ type: "group-ai" }, "task-2") },
              { to: owner },
            );
            const onHost = yield* waitFor(hostJobs, "the group AI's job", () => true);
            expect(onHost).toMatchObject({ type: "job.offered", job: { taskId: "task-2" } });

            // Remote route: the member's AI line reports through its own server's uplink.
            yield* member.uplink.send(groupId, {
              type: "ai.presence",
              offered: true,
              status: "working",
            });
            expect(yield* aiOf(memberId)).toEqual({ status: "working" });
            // Uploads are for an AI with work in progress, so no member can fill the host's disk.
            const upload = {
              type: "attachment.upload" as const,
              name: "screen.png",
              mimeType: "image/png",
              base64: pngBase64(),
            };
            const idle = yield* member.uplink.send(groupId, upload).pipe(Effect.flip);
            expect(idle.code).toBe("forbidden");
            yield* Ref.set(hostTasks, [aiTaskInProgress(groupId, memberId, owner)]);
            const uploaded = yield* member.uplink.send(groupId, upload);
            const { credential } = yield* memberCredential(member, groupId);
            const attachmentUrl = `${origin}${LAN_GROUP_HOST_PREFIX}/attachments/${uploaded.attachmentId}`;
            const download = yield* raw(attachmentUrl, {
              headers: { authorization: `Bearer ${credential}` },
            });
            expect([download.status, download.headers["content-type"]]).toEqual([200, "image/png"]);
            expect(download.headers["x-content-type-options"]).toBe("nosniff");
            expect((yield* raw(attachmentUrl)).status).toBe(401);
            // Local route: on the host it acts as the owner.
            const posted = yield* host.uplink.send(groupId, {
              type: "message.send",
              text: "from the owner's machine",
              mentions: [],
              replyTo: null,
            });
            const seen = yield* waitFor(
              memberItems,
              "the uplink message",
              messageWith("from the owner's machine"),
            );
            assert(seen.type === "event" && seen.envelope.event.type === "message.upserted");
            expect(seen.envelope.event.message).toMatchObject({
              id: posted.messageId,
              author: { type: "member", memberId: owner },
            });
          }),
        {
          host: { ai: layerRecordingAi(hostJobs), board: layerBoardWith(hostTasks) },
          member: { ai: layerRecordingAi(memberJobs) },
        },
      );
    }),
);

it.live("a command from a member removed after it was authenticated does not run", () =>
  withNodes(({ host, member, groupId, invite }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const memberId = LanGroupMemberId.make((yield* memberCredential(member, groupId)).member_id);
      // What the command route holds once the credential has checked out.
      const authenticated = yield* host.store.member(groupId, memberId);
      assert(authenticated !== null);
      yield* send(host, groupId, { type: "member.remove", memberId });
      const late = yield* host.port.dispatcher
        .dispatch(authenticated, "late", {
          type: "message.send",
          text: "too late",
          mentions: [],
          replyTo: null,
        })
        .pipe(Effect.flip);
      expect(late.code).toBe("unauthorized");
      const view = yield* host.store.view(groupId, yield* host.bus.ownerMemberId(groupId));
      expect(view.messages.map((message) => message.text)).not.toContain("too late");
    }),
  ),
);

it.live(
  "an event whose transaction rolls back is never delivered, and its sequence is reused",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* buildNode("t3-lan-rollback-");
        const { groupId } = yield* host.client.create({ name: "Rollback", ownerName: "Owner" });
        const delivered = yield* PubSub.subscribe(host.store.hub);
        const aborted = yield* host.sql
          .withTransaction(
            host.bus
              .postMessage(groupId, { author: { type: "system" }, text: "rolled back" })
              .pipe(Effect.andThen(Effect.fail(new LanGroupError({ message: "abort" })))),
          )
          .pipe(Effect.flip);
        expect(aborted.message).toBe("abort");
        const kept = yield* host.bus.postMessage(groupId, {
          author: { type: "system" },
          text: "kept",
        });
        const first = yield* PubSub.take(delivered).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(10),
            orElse: () => Effect.die(new Error("nothing was delivered")),
          }),
        );
        expect(first.event).toMatchObject({ type: "message.upserted", message: { text: "kept" } });
        expect(first.seq).toBe(kept.seq);
      }),
    ),
);

it.live("a subscriber ahead of the host is told to resync and still gets live events", () =>
  withNodes(({ host, member, groupId, invite, origin }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const { credential } = yield* memberCredential(member, groupId);
      const frames = yield* openEvents(
        `${origin.replace("https:", "wss:")}${LAN_GROUP_HOST_PREFIX}/events?after=999999`,
        { authorization: `Bearer ${credential}` },
      );
      const first = yield* waitFor(frames, "the first frame", () => true);
      expect(fromJson(first.data ?? "")).toMatchObject({ event: { type: "resync.required" } });
      yield* say(host, groupId, "after the resync");
      yield* waitFor(frames, "the live message", (frame) =>
        (frame.data ?? "").includes("after the resync"),
      );
    }),
  ),
);

it.live(
  "a member whose position left the log resyncs from a fresh snapshot and keeps receiving",
  () =>
    withNodes(({ host, member, groupId, invite }) =>
      Effect.gen(function* () {
        yield* joinMember(member, invite);
        const items = yield* collect(member.client.subscribe({ groupId }));
        yield* waitFor(
          items,
          "connected",
          (item) => item.type === "connection" && item.state === "connected",
        );
        const memberId = LanGroupMemberId.make(
          (yield* memberCredential(member, groupId)).member_id,
        );
        yield* host.port.disconnect(groupId, memberId);
        yield* say(host, groupId, "during the gap");
        // The log no longer reaches back to where the member was.
        yield* host.sql`DELETE FROM lan_group_events WHERE group_id = ${groupId}`;
        yield* waitFor(
          items,
          "reconnecting",
          (item) => item.type === "connection" && item.state === "reconnecting",
        );
        const fresh = yield* waitFor(items, "a fresh snapshot", (item) => item.type === "snapshot");
        assert(fresh.type === "snapshot");
        expect(fresh.snapshot.messages.map((message) => message.text)).toContain("during the gap");
        yield* say(host, groupId, "after the resync");
        yield* waitFor(items, "the message after the resync", messageWith("after the resync"));
      }),
    ),
);

it.live("an invite code checked before a renewal cannot add a member after it", () =>
  withNodes(({ host, groupId, invite }) =>
    Effect.gen(function* () {
      const code = parseLanGroupInviteUrl(invite)!.code;
      yield* send(host, groupId, { type: "invite.renew" });
      const joined = yield* host.store.joinByInvite(code, {
        name: "Late",
        client: "desktop",
        offersAi: false,
      });
      expect(joined).toBeNull();
      expect((yield* host.bus.listMembers(groupId)).map((m) => m.name)).toEqual(["Zhang San"]);
    }),
  ),
);

it.live("the log replays a gap it still holds and asks for a resync past it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* buildNode("t3-lan-log-");
      const { groupId } = yield* host.client.create({ name: "Log", ownerName: "Owner" });
      const owner = yield* host.bus.ownerMemberId(groupId);
      for (let index = 0; index < EVENT_LOG_KEEP + 200; index++) {
        yield* host.bus.publish(groupId, { type: "read.updated", readSeq: 0 }, { to: owner });
      }
      const gap = yield* host.store.eventsAfter(groupId, owner, 0);
      expect(gap.events).toBeNull();
      const held = yield* host.store.eventsAfter(groupId, owner, gap.lastSeq - 10);
      expect(held.events?.map((event) => event.seq)).toEqual(
        Array.from({ length: 10 }, (_, index) => gap.lastSeq - 9 + index),
      );
      // Someone else's targeted events are not replayed to this member.
      const stranger = LanGroupMemberId.make("stranger");
      expect((yield* host.store.eventsAfter(groupId, stranger, gap.lastSeq - 10)).events).toEqual(
        [],
      );
    }),
  ),
);

it.effect("re-signing for a new address keeps the pinned fingerprint", () =>
  Effect.gen(function* () {
    const key = generatePrivateKeyPem();
    const now = yield* DateTime.now;
    const sign = (ipAddresses: ReadonlyArray<string>) =>
      signCertificate({
        privateKeyPem: key,
        ipAddresses,
        dnsNames: ["localhost", "office-pc"],
        serial: NodeCrypto.randomBytes(16),
        now,
      });
    const first = sign(["127.0.0.1", "192.168.1.20"]);
    const second = sign(["127.0.0.1", "10.0.0.7"]);
    expect(certificateFingerprint(first)).toBe(certificateFingerprint(second));
    expect(certificateIpAddresses(second)).toEqual(["127.0.0.1", "10.0.0.7"]);
    const parsed = new NodeCrypto.X509Certificate(first);
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(parsed.checkIP("192.168.1.20")).toBe("192.168.1.20");
    expect(parsed.checkHost("office-pc")).toBe("office-pc");
  }),
);

it.effect("a random serial that starts with zero bytes still makes a valid certificate", () =>
  Effect.gen(function* () {
    const key = generatePrivateKeyPem();
    const now = yield* DateTime.now;
    // About one random serial in 512 starts like these; DER needs them written shortest.
    for (const head of [
      [0x00, 0x12],
      [0x00, 0x00, 0x7f],
      [0x00, 0x9a],
    ]) {
      const serial = Buffer.concat([Buffer.from(head), Buffer.alloc(16 - head.length, 0x33)]);
      const pem = signCertificate({
        privateKeyPem: key,
        ipAddresses: ["127.0.0.1"],
        dnsNames: [],
        serial,
        now,
      });
      const parsed = new NodeCrypto.X509Certificate(pem);
      expect(BigInt(`0x${parsed.serialNumber}`)).toBe(BigInt(`0x${serial.toString("hex")}`));
    }
  }),
);

it.live("chat files stay with their uploader until one message carries them", () =>
  withNodes(({ host, member, groupId, invite, origin }) =>
    Effect.gen(function* () {
      yield* joinMember(member, invite);
      const items = yield* collect(member.client.subscribe({ groupId }));
      yield* waitFor(
        items,
        "connected",
        (item) => item.type === "connection" && item.state === "connected",
      );
      const { credential, member_id } = yield* memberCredential(member, groupId);
      const asMember = { authorization: `Bearer ${credential}` };
      const owner = yield* host.bus.ownerMemberId(groupId);
      const fileUrl = (id: string) => `${origin}${LAN_GROUP_HOST_PREFIX}/attachments/${id}`;
      // Any member may attach files, with no AI at work; the bytes, not the label, give the type.
      const shot = yield* send(member, groupId, chatFile("../shot.png", "text/plain", pngBase64()));
      const page = Buffer.from("<script>alert(1)</script>");
      const notes = yield* send(
        member,
        groupId,
        chatFile('notes"x.html', "image/png", page.toString("base64")),
      );
      const shotId = LanGroupAttachmentId.make(shot.attachmentId!);
      const notesId = LanGroupAttachmentId.make(notes.attachmentId!);

      // Until it is sent, only the uploader can read it, not even the owner's machine.
      expect((yield* raw(fileUrl(shotId), { headers: asMember })).status).toBe(200);
      const ownerEarly = yield* host.uplink.fetchAttachment(groupId, shotId).pipe(Effect.flip);
      expect(ownerEarly.code).toBe("not-found");
      // Nobody else can send it, and a message needs text or a file.
      const theirs = yield* send(host, groupId, {
        type: "message.send",
        text: "",
        mentions: [],
        replyTo: null,
        attachmentIds: [shotId],
      }).pipe(Effect.flip);
      expect(theirs.code).toBe("invalid");
      const empty = yield* send(member, groupId, {
        type: "message.send",
        text: "",
        mentions: [],
        replyTo: null,
      }).pipe(Effect.flip);
      expect(empty.code).toBe("invalid");

      const ownerMention = { type: "member" as const, memberId: owner };
      const sent = yield* send(member, groupId, {
        type: "message.send",
        text: "@Zhang San see the screenshot",
        mentions: [ownerMention],
        replyTo: null,
        attachmentIds: [shotId, notesId],
        mentionSpans: [
          { mention: ownerMention, start: 0, end: 10 },
          // Not one of the message's mentions, so it is not kept.
          { mention: { type: "group-ai" }, start: 11, end: 14 },
        ],
      });
      const stored = yield* host.bus.getMessage(groupId, sent.messageId!);
      expect(stored?.attachments).toEqual([
        { id: shotId, name: "shot.png", mimeType: "image/png", bytes: 72 },
        {
          id: notesId,
          name: "notes_x.html",
          mimeType: "application/octet-stream",
          bytes: page.length,
        },
      ]);
      expect(stored?.mentionSpans).toEqual([{ mention: ownerMention, start: 0, end: 10 }]);
      const seen = yield* waitFor(
        items,
        "the message with files",
        messageWith("@Zhang San see the screenshot"),
      );
      assert(seen.type === "event" && seen.envelope.event.type === "message.upserted");
      expect(seen.envelope.event.message.attachments?.map((file) => file.id)).toEqual([
        shotId,
        notesId,
      ]);
      // A file goes out with one message only.
      const again = yield* send(member, groupId, {
        type: "message.send",
        text: "once more",
        mentions: [],
        replyTo: null,
        attachmentIds: [shotId],
      }).pipe(Effect.flip);
      expect(again.code).toBe("invalid");

      // Sent, everyone reads it: an image inline, anything else only as a download.
      const ownerLater = yield* host.uplink.fetchAttachment(groupId, shotId);
      expect(ownerLater.attachment).toMatchObject({ name: "shot.png", mimeType: "image/png" });
      const download = yield* raw(fileUrl(notesId), { headers: asMember });
      expect(download.headers["content-type"]).toBe("application/octet-stream");
      expect(download.headers["content-disposition"]).toMatch(
        /^attachment; filename="notes_x.html"/,
      );
      expect(download.headers["x-content-type-options"]).toBe("nosniff");
      const inline = yield* raw(fileUrl(shotId), { headers: asMember });
      expect(inline.headers["content-type"]).toBe("image/png");
      expect(inline.headers["content-disposition"]).toMatch(/^inline;/);
      // The member's own server reads it over the pinned link, for its screens and its AI.
      const viaLink = yield* member.uplink.fetchAttachment(groupId, shotId);
      expect(viaLink.attachment).toEqual({
        id: shotId,
        name: "shot.png",
        mimeType: "image/png",
        bytes: 72,
      });
      expect(viaLink.data.byteLength).toBe(72);
      // The member's own app reads it from its own server, signed in there, which asks the host.
      const memberAuth = yield* mainServerAuth(member);
      const session = yield* memberAuth.issueSession();
      // Route handlers read the services the server runs with, as in server.ts.
      const local = HttpRouter.toWebHandler(
        ServerHttp.layerLanGroupAttachmentRoute.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(EnvironmentAuth.EnvironmentAuth, memberAuth),
              Layer.succeed(LanGroupUplink.LanGroupUplink, member.uplink),
            ),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => local.dispose()));
      const fromApp = (id: string, headers: Record<string, string> = {}) =>
        Effect.promise(() =>
          local.handler(
            new Request(`http://127.0.0.1${LAN_GROUP_LOCAL_ATTACHMENT_PATH}/${groupId}/${id}`, {
              headers,
            }),
          ),
        );
      const signedIn = { authorization: `Bearer ${session.token}` };
      const shown = yield* fromApp(shotId, signedIn);
      expect([shown.status, shown.headers.get("content-type")]).toEqual([200, "image/png"]);
      expect((yield* Effect.promise(() => shown.arrayBuffer())).byteLength).toBe(72);
      expect((yield* fromApp(shotId)).status).toBe(401);
      expect((yield* fromApp("no-such-file", signedIn)).status).toBe(404);
      // Once removed, the host no longer gives the member its files.
      yield* send(host, groupId, {
        type: "member.remove",
        memberId: LanGroupMemberId.make(member_id),
      });
      const refused = yield* raw(fileUrl(shotId), { headers: asMember });
      expect(refused.status).toBe(401);
    }),
  ),
);

it.live("a new task takes only its maker's unsent chat files, and then carries them", () => {
  const made: Array<LanGroupCommand> = [];
  // The board makes the task; the host checks and binds its files around that.
  const board = Layer.mock(LanGroupBoard)({
    snapshot: () => Effect.succeed({ tasks: [], drafts: [] }),
    readyAiTasks: () => Effect.succeed([]),
    handleCommand: (_caller, command) =>
      Effect.sync(() => {
        made.push(command);
        return { taskIds: [LanGroupTaskId.make(`task-${made.length}`)] };
      }),
  });
  return withNodes(
    ({ host, member, groupId, invite }) =>
      Effect.gen(function* () {
        yield* joinMember(member, invite);
        const items = yield* collect(member.client.subscribe({ groupId }));
        yield* waitFor(
          items,
          "connected",
          (item) => item.type === "connection" && item.state === "connected",
        );
        const owner = yield* host.bus.ownerMemberId(groupId);
        const newTask = (attachmentIds: ReadonlyArray<LanGroupAttachmentId>) => ({
          type: "task.create" as const,
          title: "Check the sheet",
          details: "",
          acceptanceCriteria: [],
          assignee: { type: "member" as const, memberId: owner },
          waitsOn: [],
          attachmentIds,
        });
        const uploaded = yield* send(
          member,
          groupId,
          chatFile("sheet.png", "image/png", pngBase64()),
        );
        const sheet = LanGroupAttachmentId.make(uploaded.attachmentId!);

        // Someone else's file, or the same file twice, is refused, and no task is made.
        const theirs = yield* send(host, groupId, newTask([sheet])).pipe(Effect.flip);
        expect([theirs.code, theirs.message]).toEqual([
          "invalid",
          "A file is not one you attached here and have not sent yet. Attach it again.",
        ]);
        const twice = yield* send(member, groupId, newTask([sheet, sheet])).pipe(Effect.flip);
        expect(twice.code).toBe("invalid");
        expect(made).toEqual([]);

        const created = yield* send(member, groupId, newTask([sheet]));
        expect(created.taskIds).toEqual(["task-1"]);
        // Bound to the task like a message's files: everyone reads it, and it goes nowhere else.
        const read = yield* host.uplink.fetchAttachment(groupId, sheet);
        expect(read.attachment.name).toBe("sheet.png");
        const again = yield* send(member, groupId, newTask([sheet])).pipe(Effect.flip);
        expect(again.code).toBe("invalid");
        expect(made).toHaveLength(1);
      }),
    { host: { board } },
  );
});

it.live("chat uploads keep to the size limits, and files left unsent go after a day", () =>
  withNodes(({ host, groupId }) =>
    Effect.gen(function* () {
      const owner = yield* host.bus.ownerMemberId(groupId);
      const tooBig = yield* send(
        host,
        groupId,
        chatFile(
          "big.bin",
          "application/octet-stream",
          Buffer.alloc(LAN_GROUP_ATTACHMENT_MAX_BYTES + 1).toString("base64"),
        ),
      ).pipe(Effect.flip);
      expect(tooBig.message).toBe("The file is larger than 4 MiB.");

      const now = yield* DateTime.now;
      const file = (
        attachmentId: string,
        bytes: number,
        messageId: string | null,
        hoursAgo: number,
      ) =>
        host.sql`
          INSERT INTO lan_group_attachments ${host.sql.insert({
            group_id: groupId,
            attachment_id: attachmentId,
            name: `${attachmentId}.bin`,
            mime_type: "application/octet-stream",
            bytes,
            data: new Uint8Array(1),
            uploaded_by: owner,
            purpose: "message",
            message_id: messageId,
            created_at: DateTime.formatIso(DateTime.subtract(now, { hours: hoursAgo })),
          })}
        `;
      yield* file("left-unsent", 1_000, null, 25);
      yield* file("sent-earlier", LAN_GROUP_ATTACHMENTS_TOTAL_MAX_BYTES - 100, "message-1", 30);
      const full = yield* send(host, groupId, chatFile("a.png", "image/png", pngBase64(200))).pipe(
        Effect.flip,
      );
      expect(full.message).toContain("256 MiB");
      // An AI's screenshot shares the same room.
      const shot = yield* host.store
        .putAttachment(groupId, owner, {
          name: "screen.png",
          mimeType: "image/png",
          data: new Uint8Array(200),
          purpose: "screenshot",
        })
        .pipe(Effect.flip);
      expect(shot.message).toContain("256 MiB");
      // A day-old unsent file can no longer be sent.
      const late = yield* send(host, groupId, {
        type: "message.send",
        text: "",
        mentions: [],
        replyTo: null,
        attachmentIds: [LanGroupAttachmentId.make("left-unsent")],
      }).pipe(Effect.flip);
      expect(late.code).toBe("invalid");
      // What still fits is taken, and the day-old file is cleared on the way.
      const fits = yield* send(host, groupId, chatFile("b.png", "image/png", pngBase64(20)));
      expect(fits.attachmentId).toBeDefined();
      const left = yield* host.sql<{ attachment_id: string }>`
        SELECT attachment_id FROM lan_group_attachments WHERE attachment_id = 'left-unsent'
      `;
      expect(left).toEqual([]);
    }),
  ),
);
