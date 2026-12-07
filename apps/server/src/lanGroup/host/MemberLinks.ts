// @effect-diagnostics nodeBuiltinImport:off - Member links reach the host over node:https with a pinned certificate.
import { WebSocket as NodeWebSocket } from "@effect/platform-node/NodeWS";
import {
  LAN_GROUP_HOST_PREFIX,
  type LanGroupAttachmentId,
  type LanGroupCommand,
  LanGroupCommandEnvelope,
  LanGroupCommandResult,
  type LanGroupConnectionState,
  LanGroupError,
  LanGroupEventEnvelope,
  LanGroupId,
  type LanGroupJobRequest,
  type LanGroupJoinInput,
  LanGroupJoinRequest,
  LanGroupJoinResult,
  LanGroupMemberId,
  type LanGroupMessage,
  LanGroupRequestId,
  LanGroupSnapshot,
  type LanGroupStreamItem,
  type LanGroupSummary,
  parseLanGroupInviteUrl,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import { isLanGroupJobEvent, LanGroupJobs, LanGroupPersonalAi } from "../ports/LanGroupAi.ts";
import type { LanGroupAttachmentData } from "../ports/LanGroupBus.ts";
import { attachmentResponseName } from "./attachmentFiles.ts";
import { ensureLanGroupHostSchema } from "./schema.ts";
import { PeerNotOnLan, PinnedCertificateMismatch, pinnedConnection } from "./tls.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const OPEN_TIMEOUT = Duration.seconds(10);
const MAX_RETRY_DELAY_MS = 30_000;
// After this many failed tries in a row the group shows as offline, not reconnecting.
const OFFLINE_AFTER_FAILURES = 3;
const REMOVED_CLOSE_CODE = 4001;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

interface LinkRow {
  readonly group_id: string;
  readonly host_url: string;
  readonly cert_fingerprint: string;
  readonly credential: string;
  readonly member_id: string;
  readonly name: string;
  readonly group_name: string;
}

interface Link {
  readonly groupId: LanGroupId;
  readonly row: LinkRow;
  snapshot: LanGroupSnapshot | null;
  connection: LanGroupConnectionState;
  readonly items: PubSub.PubSub<LanGroupStreamItem>;
}

interface HostTarget {
  readonly hostUrl: string;
  readonly fingerprint: string;
  readonly credential: string | null;
}

const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const decodeJoinResult = decodeJson(LanGroupJoinResult);
const decodeSnapshot = decodeJson(LanGroupSnapshot);
const decodeCommandResult = decodeJson(LanGroupCommandResult);
const decodeEnvelope = decodeJson(LanGroupEventEnvelope);
const decodeHostError = decodeJson(
  Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.String }),
);
const encodeJoinRequest = Schema.encodeEffect(Schema.fromJsonString(LanGroupJoinRequest));
const encodeCommandEnvelope = Schema.encodeEffect(Schema.fromJsonString(LanGroupCommandEnvelope));
const badRequest = new LanGroupError({ message: "That request is not valid.", code: "invalid" });

const unreachable = new LanGroupError({
  message: "The group's computer could not be reached.",
  code: "unreachable",
});
const pinMismatch = new LanGroupError({
  message: "The group's computer did not show the certificate the invite link names.",
  code: "forbidden",
});
const isPinMismatch = Schema.is(PinnedCertificateMismatch);
const notOnLan = new LanGroupError({
  message: "The group's computer is not on this local network.",
  code: "forbidden",
});
const isNotOnLan = Schema.is(PeerNotOnLan);
const connectionError = (error: Error) =>
  isPinMismatch(error) ? pinMismatch : isNotOnLan(error) ? notOnLan : unreachable;
const notJoined = new LanGroupError({
  message: "This machine is not in that group.",
  code: "not-found",
});

interface HostResponse {
  readonly status: number;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly data: Buffer;
}

/** One request to a host over a connection whose certificate was checked before writing. */
const hostRequestBytes = (
  target: HostTarget,
  method: "GET" | "POST",
  path: string,
  payload?: string,
) =>
  Effect.callback<HostResponse, LanGroupError>((resume) => {
    const pinned = pinnedConnection(target.fingerprint);
    const request = NodeHttps.request(
      new URL(`${LAN_GROUP_HOST_PREFIX}${path}`, target.hostUrl),
      {
        method,
        headers: {
          ...(target.credential === null ? {} : { authorization: `Bearer ${target.credential}` }),
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
              }),
        },
        createConnection: pinned.createConnection,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (response) => {
        const chunks: Array<Buffer> = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) request.destroy();
          else chunks.push(chunk);
        });
        response.on("end", () =>
          resume(
            Effect.succeed({
              status: response.statusCode ?? 0,
              headers: response.headers,
              data: Buffer.concat(chunks),
            }),
          ),
        );
        response.on("error", () => resume(Effect.fail(unreachable)));
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", (error) => resume(Effect.fail(connectionError(error))));
    request.end(payload);
    // Given up: the request, and a connection still in its handshake.
    return Effect.sync(() => {
      request.destroy();
      pinned.cancel();
    });
  });

const hostRequest = (target: HostTarget, method: "GET" | "POST", path: string, payload?: string) =>
  hostRequestBytes(target, method, path, payload).pipe(
    Effect.map((response) => ({
      status: response.status,
      body: response.data.toString("utf8"),
    })),
  );

/** The host's refusal as a LanGroupError. */
const hostError = (response: { readonly status: number; readonly body: string }) =>
  decodeHostError(response.body).pipe(
    Effect.orElseSucceed(() => ({
      code: undefined,
      message: `The group answered ${response.status}.`,
    })),
    Effect.flatMap((error) =>
      Effect.fail(
        new LanGroupError({
          message: error.message,
          code: error.code ?? (response.status === 401 ? "unauthorized" : "invalid"),
        }),
      ),
    ),
  );

/** The host's answer, or its error as a LanGroupError. */
const decodeReply = <A>(
  response: { readonly status: number; readonly body: string },
  decode: (body: string) => Effect.Effect<A, Schema.SchemaError>,
) =>
  response.status === 200
    ? decode(response.body).pipe(
        Effect.mapError(
          () =>
            new LanGroupError({ message: "The group's computer answered oddly.", code: "invalid" }),
        ),
      )
    : hostError(response);

/** `ws` with the same pinned connection, so the bearer credential only goes to the pinned host. */
const pinnedWebSocket =
  (fingerprint: string): Socket.WebSocketConstructor["Service"] =>
  (url, options) => {
    const headers =
      typeof options === "object" && !Array.isArray(options) ? options.headers : undefined;
    const pinned = pinnedConnection(fingerprint);
    const socket = new NodeWebSocket(url, {
      ...(headers === undefined ? {} : { headers }),
      // `ws` hands this to node:https, which accepts a connection made asynchronously.
      createConnection: pinned.createConnection as never,
    });
    // An error while still connecting would otherwise go unhandled once Effect stops listening.
    socket.on("error", () => undefined);
    // A socket closed while connecting, as on a timeout or a retry, ends its handshake too.
    socket.on("close", pinned.cancel);
    return socket;
  };

const upsertBy = <T extends { readonly id: string }>(items: ReadonlyArray<T>, next: T) => {
  const index = items.findIndex((item) => item.id === next.id);
  return index === -1 ? [...items, next] : items.map((item, at) => (at === index ? next : item));
};

/** The snapshot with one more event applied, as the web reducer does. */
const applyEvent = (
  snapshot: LanGroupSnapshot,
  envelope: LanGroupEventEnvelope,
): LanGroupSnapshot => {
  if (envelope.seq <= snapshot.lastSeq) return snapshot;
  const next = { ...snapshot, lastSeq: envelope.seq };
  const event = envelope.event;
  switch (event.type) {
    case "group.updated":
      return { ...next, group: event.group };
    case "member.upserted":
      return { ...next, members: upsertBy(next.members, event.member) };
    case "member.removed":
      return { ...next, members: next.members.filter((member) => member.id !== event.memberId) };
    case "message.upserted":
      return {
        ...next,
        messages: upsertBy(next.messages, event.message).toSorted((a, b) => a.seq - b.seq),
      };
    case "task.upserted":
      return { ...next, tasks: upsertBy(next.tasks, event.task) };
    case "draft.upserted":
      return { ...next, drafts: upsertBy(next.drafts, event.draft) };
    case "read.updated":
      return { ...next, readSeq: Math.max(next.readSeq, event.readSeq) };
    case "job-request.upserted": {
      const same = (request: LanGroupJobRequest) =>
        request.jobId === event.request.jobId && request.requestId === event.request.requestId;
      const requests = next.jobRequests ?? [];
      return {
        ...next,
        jobRequests: requests.some(same)
          ? requests.map((request) => (same(request) ? event.request : request))
          : [...requests, event.request],
      };
    }
    case "task-change.upserted":
      return { ...next, taskChanges: upsertBy(next.taskChanges ?? [], event.proposal) };
    default:
      return next;
  }
};

const mentionsMe = (message: LanGroupMessage, me: string) =>
  message.mentions.some((mention) => mention.type === "member" && mention.memberId === me);

/** Messages after my read position that others wrote, and those that @ me. */
const unreadCounts = (snapshot: LanGroupSnapshot) => {
  let unread = 0;
  let mentions = 0;
  for (const message of snapshot.messages) {
    if (message.seq <= snapshot.readSeq) continue;
    if (message.author.type === "member" && message.author.memberId === snapshot.me) continue;
    unread += 1;
    if (mentionsMe(message, snapshot.me)) mentions += 1;
  }
  return { unread, mentions };
};

export class LanGroupMemberLinks extends Context.Service<
  LanGroupMemberLinks,
  {
    readonly has: (groupId: LanGroupId) => boolean;
    readonly join: (input: LanGroupJoinInput) => Effect.Effect<LanGroupId, LanGroupError>;
    /** Tells the host this member leaves, when it can, and forgets the group. */
    readonly leave: (groupId: LanGroupId) => Effect.Effect<void, LanGroupError>;
    readonly summaries: () => ReadonlyArray<LanGroupSummary>;
    readonly subscribe: (groupId: LanGroupId) => Stream.Stream<LanGroupStreamItem, LanGroupError>;
    readonly command: (
      groupId: LanGroupId,
      requestId: string,
      command: LanGroupCommand,
    ) => Effect.Effect<LanGroupCommandResult, LanGroupError>;
    /** A group file as the host lets this member read it; the host checks the member each time. */
    readonly attachment: (
      groupId: LanGroupId,
      attachmentId: LanGroupAttachmentId,
    ) => Effect.Effect<LanGroupAttachmentData, LanGroupError>;
    /** Pinged whenever a summary may have changed. */
    readonly changes: PubSub.PubSub<void>;
  }
>()("t3/lanGroup/host/MemberLinks/LanGroupMemberLinks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupHostSchema.pipe(Effect.orDie);
  const jobs = yield* LanGroupJobs;
  const personalAi = yield* LanGroupPersonalAi;
  const changes = yield* PubSub.sliding<void>(1);
  const fibers = yield* FiberMap.make<string>();
  const links = new Map<string, Link>();

  const target = (link: Link): HostTarget => ({
    hostUrl: link.row.host_url,
    fingerprint: link.row.cert_fingerprint,
    credential: link.row.credential,
  });
  const emit = (link: Link, item: LanGroupStreamItem) =>
    PubSub.publish(link.items, item).pipe(Effect.andThen(PubSub.publish(changes, undefined)));
  const setConnection = (link: Link, state: LanGroupConnectionState) =>
    link.connection === state
      ? Effect.void
      : Effect.suspend(() => {
          link.connection = state;
          return emit(link, { type: "connection", state });
        });
  const setSnapshot = (link: Link, snapshot: LanGroupSnapshot) =>
    Effect.suspend(() => {
      link.snapshot = snapshot;
      return emit(link, { type: "snapshot", snapshot });
    });

  /** The host's snapshot, or "removed" when it no longer accepts this member. */
  const fetchSnapshot = Effect.fn("LanGroupMemberLinks.fetchSnapshot")(function* (link: Link) {
    const response = yield* hostRequest(target(link), "GET", "/snapshot");
    if (response.status === 401) return "removed" as const;
    return yield* decodeReply(response, decodeSnapshot);
  });

  const forget = Effect.fn("LanGroupMemberLinks.forget")(function* (link: Link) {
    links.delete(link.groupId);
    yield* sql`DELETE FROM lan_group_links WHERE group_id = ${link.groupId}`.pipe(Effect.ignore);
    yield* PubSub.publish(changes, undefined);
  });

  const removedByHost = Effect.fn("LanGroupMemberLinks.removedByHost")(function* (
    link: Link,
    announced: boolean,
  ) {
    if (!announced) {
      const seq = (link.snapshot?.lastSeq ?? 0) + 1;
      yield* emit(link, { type: "event", envelope: { seq, event: { type: "you.removed" } } });
    }
    yield* setConnection(link, "offline");
    yield* forget(link);
  });

  /** One connection: catch up from the last event this member has, then follow live events. */
  const connectOnce = Effect.fn("LanGroupMemberLinks.connectOnce")(function* (
    link: Link,
    linkCameOnline: Effect.Effect<void>,
  ) {
    if (link.snapshot === null) {
      const fetched = yield* fetchSnapshot(link);
      if (fetched === "removed") return "removed" as const;
      yield* setSnapshot(link, fetched);
    }
    const after = link.snapshot?.lastSeq ?? 0;
    const url = new URL(`${LAN_GROUP_HOST_PREFIX}/events?after=${after}`, link.row.host_url);
    url.protocol = "wss:";
    const socket = yield* Socket.makeWebSocket(url.toString(), {
      headers: { authorization: `Bearer ${link.row.credential}` },
      openTimeout: OPEN_TIMEOUT,
    }).pipe(
      Effect.provideService(
        Socket.WebSocketConstructor,
        pinnedWebSocket(link.row.cert_fingerprint),
      ),
    );
    const reader = yield* socket.reader.pipe(Effect.option);
    if (reader._tag === "None") {
      // Refused or unreachable: the snapshot request tells a removed member from a network fault.
      const probe = yield* fetchSnapshot(link);
      if (probe === "removed") return "removed" as const;
      yield* setSnapshot(link, probe);
      return "retry" as const;
    }
    yield* setConnection(link, "connected");
    yield* linkCameOnline;
    while (true) {
      const frames = yield* reader.value.pull.pipe(
        Effect.catchTags({
          SocketError: (error) =>
            Effect.succeed(
              error.reason._tag === "SocketCloseError" && error.reason.code === REMOVED_CLOSE_CODE
                ? ("removed" as const)
                : ("retry" as const),
            ),
        }),
      );
      if (typeof frames === "string") return frames;
      for (const frame of frames) {
        const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
        const envelope = yield* decodeEnvelope(text).pipe(Effect.option);
        if (envelope._tag === "None") continue;
        const { event } = envelope.value;
        // A fresh snapshot, then events from its position on a new connection.
        if (event.type === "resync.required") {
          const fetched = yield* fetchSnapshot(link);
          if (fetched === "removed") return "removed" as const;
          yield* setSnapshot(link, fetched);
          return "resync" as const;
        }
        // Already in the snapshot or seen: each event reaches this machine's clients once.
        if (link.snapshot !== null && envelope.value.seq <= link.snapshot.lastSeq) continue;
        if (isLanGroupJobEvent(event)) {
          yield* jobs.receive(link.groupId, event);
        }
        if (link.snapshot !== null) link.snapshot = applyEvent(link.snapshot, envelope.value);
        yield* emit(link, { type: "event", envelope: envelope.value });
        if (event.type === "you.removed") return "announced" as const;
      }
    }
  });

  const runLink = Effect.fn("LanGroupMemberLinks.runLink")(function* (link: Link) {
    let failures = 0;
    // The link to the host is up again; the host resends missed job offers on its side.
    const linkCameOnline = Effect.sync(() => {
      failures = 0;
    });
    while (true) {
      // Any fault short of being removed is retried; only leaving stops the link.
      const outcome = yield* Effect.scoped(connectOnce(link, linkCameOnline)).pipe(
        Effect.orElseSucceed(() => "retry" as const),
        Effect.catchDefect((defect) =>
          Effect.logWarning("LAN group link failed", defect).pipe(Effect.as("retry" as const)),
        ),
      );
      if (outcome === "removed" || outcome === "announced") {
        return yield* removedByHost(link, outcome === "announced");
      }
      if (outcome === "resync") continue;
      failures += 1;
      yield* setConnection(link, failures > OFFLINE_AFTER_FAILURES ? "offline" : "reconnecting");
      yield* Effect.sleep(
        Duration.millis(Math.min(1000 * 2 ** (failures - 1), MAX_RETRY_DELAY_MS)),
      );
    }
  });

  const start = Effect.fn("LanGroupMemberLinks.start")(function* (
    row: LinkRow,
    snapshot: LanGroupSnapshot | null,
  ) {
    const link: Link = {
      groupId: LanGroupId.make(row.group_id),
      row,
      snapshot,
      connection: "reconnecting",
      items: yield* PubSub.unbounded<LanGroupStreamItem>(),
    };
    links.set(row.group_id, link);
    yield* FiberMap.run(fibers, row.group_id, runLink(link));
    yield* PubSub.publish(changes, undefined);
  });

  for (const row of yield* sql<LinkRow>`SELECT * FROM lan_group_links ORDER BY created_at`.pipe(
    Effect.orElseSucceed((): ReadonlyArray<LinkRow> => []),
  )) {
    yield* start(row, null);
  }

  const join = Effect.fn("LanGroupMemberLinks.join")(function* (input: LanGroupJoinInput) {
    const parts = parseLanGroupInviteUrl(input.inviteUrl);
    if (parts === null) {
      return yield* new LanGroupError({
        message: "That is not a group invite link.",
        code: "invalid",
      });
    }
    const payload = yield* encodeJoinRequest({
      inviteCode: parts.code,
      name: input.name,
      client: "desktop",
      offersAi: yield* personalAi.offered(),
    }).pipe(Effect.mapError(() => badRequest));
    const response = yield* hostRequest(
      { hostUrl: parts.hostUrl, fingerprint: parts.certFingerprint, credential: null },
      "POST",
      "/join",
      payload,
    );
    const result = yield* decodeReply(response, decodeJoinResult);
    const row: LinkRow = {
      group_id: result.groupId,
      host_url: parts.hostUrl,
      cert_fingerprint: parts.certFingerprint,
      credential: result.credential,
      member_id: result.memberId,
      name: input.name,
      group_name: result.snapshot.group.name,
    };
    yield* sql`
      INSERT OR REPLACE INTO lan_group_links ${sql.insert({
        ...row,
        created_at: DateTime.formatIso(yield* DateTime.now),
      })}
    `.pipe(
      Effect.mapError(
        () => new LanGroupError({ message: "Could not save the group.", code: "unavailable" }),
      ),
    );
    yield* start(row, result.snapshot);
    return result.groupId;
  });

  const command = Effect.fn("LanGroupMemberLinks.command")(function* (
    groupId: LanGroupId,
    requestId: string,
    groupCommand: LanGroupCommand,
  ) {
    const link = links.get(groupId);
    if (link === undefined) return yield* notJoined;
    const payload = yield* encodeCommandEnvelope({
      requestId: LanGroupRequestId.make(requestId),
      command: groupCommand,
    }).pipe(Effect.mapError(() => badRequest));
    const response = yield* hostRequest(target(link), "POST", "/command", payload);
    return yield* decodeReply(response, decodeCommandResult);
  });

  const attachment = Effect.fn("LanGroupMemberLinks.attachment")(function* (
    groupId: LanGroupId,
    attachmentId: LanGroupAttachmentId,
  ) {
    const link = links.get(groupId);
    if (link === undefined) return yield* notJoined;
    const response = yield* hostRequestBytes(
      target(link),
      "GET",
      `/attachments/${encodeURIComponent(attachmentId)}`,
    );
    if (response.status !== 200) {
      return yield* hostError({ status: response.status, body: response.data.toString("utf8") });
    }
    const data = new Uint8Array(response.data);
    const mimeType = response.headers["content-type"]?.split(";")[0]?.trim() ?? "";
    return {
      attachment: {
        id: attachmentId,
        name: attachmentResponseName(response.headers["content-disposition"]),
        mimeType: mimeType === "" ? "application/octet-stream" : mimeType,
        bytes: data.byteLength,
      },
      data,
    } satisfies LanGroupAttachmentData;
  });

  return LanGroupMemberLinks.of({
    has: (groupId) => links.has(groupId),
    join,
    leave: Effect.fn("LanGroupMemberLinks.leave")(function* (groupId) {
      const link = links.get(groupId);
      if (link === undefined) return;
      yield* FiberMap.remove(fibers, groupId);
      yield* command(groupId, `leave:${link.row.member_id}`, {
        type: "member.remove",
        memberId: LanGroupMemberId.make(link.row.member_id),
      }).pipe(Effect.ignore);
      yield* forget(link);
    }),
    summaries: () =>
      [...links.values()].map((link) => ({
        groupId: link.groupId,
        name: link.snapshot?.group.name ?? link.row.group_name,
        role: "member" as const,
        connection: link.connection,
        ...(link.snapshot === null ? { unread: 0, mentions: 0 } : unreadCounts(link.snapshot)),
      })),
    subscribe: (groupId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const link = links.get(groupId);
          if (link === undefined) return yield* notJoined;
          const subscription = yield* PubSub.subscribe(link.items);
          const head: Array<LanGroupStreamItem> = [{ type: "connection", state: link.connection }];
          if (link.snapshot !== null) head.push({ type: "snapshot", snapshot: link.snapshot });
          return Stream.concat(Stream.fromIterable(head), Stream.fromSubscription(subscription));
        }),
      ),
    command,
    attachment,
    changes,
  });
});

export const layer = Layer.effect(LanGroupMemberLinks, make);
