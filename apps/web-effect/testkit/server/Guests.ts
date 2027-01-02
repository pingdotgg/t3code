import {
  GuestRouteErrorBody,
  GUEST_SHARE_TTL_MS,
  GuestShareCreateError,
  GUEST_HISTORY_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestRedeemRequest,
} from "@t3tools/contracts/guestShare";
import { CommandId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import { decideGuestShareCommand } from "@t3tools/shared/guestShareDecider";
import { guestShareView, guestThreadModel } from "@t3tools/shared/guestShareView";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { endpoints, type FakeReply, json, raw, type ServerContext } from "./Context.ts";

const [HISTORY_PAGE] = endpoints.orchestration.endpoints.threadHistoryPage.success;

/** The T3 Connect host the fake's guest links are served from. */
const GUEST_HOST = "guest.example.test";
import type { FakeShell } from "./Shell.ts";
import type { FakeThreads } from "./Threads.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)));
const decodeRedeem = Schema.decodeUnknownSync(Schema.fromJsonString(GuestRedeemRequest));

/**
 * A shared thread as its guest reaches it: the invite redeems once for a session, and the
 * session streams the share's view and the thread, and reads its history. An invite is
 * `<share id>.<signature>`, and the fake takes any signature.
 */
export const install = (ctx: ServerContext, shell: FakeShell, threads: FakeThreads) => {
  const sessions = new Set<string>();
  const sharedThread = (shareId: string) => {
    for (const row of shell.current().threads) {
      const projection = threads.projection(row.id);
      if (projection?.thread.guestShare?.id === shareId) return projection;
    }
    return undefined;
  };
  // apps/server's guest errorResponse.
  const refused = (status: number, reason: string, message: string) =>
    json(GuestRouteErrorBody, { reason, message }, { status });

  const redeems = ctx.route(`${GUEST_ROUTE_PREFIX}/redeem`, ({ body }) =>
    Effect.gen(function* () {
      const request = decodeRedeem(body ?? "");
      const shareId = request.credential.split(".")[0] ?? "";
      const projection = sharedThread(shareId);
      if (projection === undefined)
        return refused(403, "inactive", "This link is no longer active.");
      const now = yield* DateTime.now;
      const decided = decideGuestShareCommand({
        thread: projection.thread,
        command: {
          type: "thread.guest-share.redeem",
          commandId: CommandId.make(`redeem-${shareId}`),
          threadId: projection.thread.id,
          shareId: projection.thread.guestShare!.id,
          guestName: request.name,
        },
        now,
      });
      if (Result.isFailure(decided)) return refused(403, "inactive", decided.failure);
      threads.emit(projection.thread.id, [
        {
          type: "thread.guest-share-updated",
          threadId: projection.thread.id,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: decided.success,
        },
      ]);
      sessions.add(shareId);
      return raw(null, { status: 204 });
    }),
  );
  const withSession = (
    url: URL,
    reply: (shareId: string) => FakeReply | Effect.Effect<FakeReply>,
  ) => {
    const shareId = url.searchParams.get(GUEST_SHARE_PARAM) ?? "";
    if (!sessions.has(shareId) || sharedThread(shareId) === undefined) {
      return Effect.succeed(refused(401, "inactive", "This link is no longer active."));
    }
    const replied = reply(shareId);
    return Effect.isEffect(replied) ? replied : Effect.succeed(replied);
  };
  ctx.route(`${GUEST_ROUTE_PREFIX}/session`, ({ url }) =>
    withSession(url, () => raw(null, { status: 204 })),
  );
  // The share's view and the thread's snapshot open the stream, as the server's do.
  const streams = ctx.route(`${GUEST_ROUTE_PREFIX}/stream`, ({ url }) =>
    withSession(url, (shareId) => {
      const projection = sharedThread(shareId)!;
      const view = guestShareView(
        projection.thread,
        guestThreadModel(projection.thread.modelSelection, ctx.host.serverConfig.providers),
      );
      const snapshot = threads.snapshotOf(projection.thread.id, false);
      if (view === null || snapshot === undefined)
        return refused(401, "unavailable", "Join first.");
      const events: ReadonlyArray<GuestStreamEvent> = [
        { type: "view", view },
        { type: "thread", item: snapshot },
      ];
      return raw(events.map((event) => `data: ${encodeEvent(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }),
  );
  const histories = ctx.route(GUEST_HISTORY_ROUTE, ({ url }) =>
    withSession(url, (shareId) =>
      Effect.map(
        threads.historyPage(sharedThread(shareId)!.thread.id, url.searchParams.get("cursor") ?? ""),
        (page) => (page instanceof Response ? page : json(HISTORY_PAGE!, page)),
      ),
    ),
  );

  // apps/server GuestShareService.create: the share opens on the thread, and its invite links to it.
  let shareCount = 0;
  const created = answer(ctx.host, WS_METHODS.guestShareCreate, ({ threadId }) =>
    Effect.gen(function* () {
      const projection = threads.projection(threadId);
      if (projection === undefined) {
        ctx.miss(`a guest link for unknown thread ${threadId}`);
        return yield* new GuestShareCreateError({ reason: "thread_unavailable" });
      }
      const now = yield* DateTime.now;
      shareCount += 1;
      const shareId = GuestShareId.make(`share-${ctx.idPrefix}-${shareCount}`);
      const decided = decideGuestShareCommand({
        thread: projection.thread,
        command: {
          type: "thread.guest-share.open",
          commandId: CommandId.make(`open-${shareId}`),
          threadId,
          shareId,
          host: GUEST_HOST,
          expiresAt: DateTime.formatIso(DateTime.add(now, { milliseconds: GUEST_SHARE_TTL_MS })),
        },
        now,
      });
      if (Result.isFailure(decided) || decided.success.guestShare == null) {
        return yield* new GuestShareCreateError({ reason: "thread_unavailable" });
      }
      threads.emit(threadId, [
        {
          type: "thread.guest-share-updated",
          threadId,
          providerInstanceId: projection.thread.providerInstanceId,
          occurredAt: now,
          payload: decided.success,
        },
      ]);
      return {
        url: `https://${GUEST_HOST}/guest#${shareId}.signature`,
        share: decided.success.guestShare,
      };
    }),
  );

  // apps/server ProjectionStore.listGuestShares: links not expired on the host's clock, newest first.
  const listed = answer(ctx.host, WS_METHODS.guestShareList, () =>
    Effect.map(DateTime.now, (now) =>
      shell
        .current()
        .threads.flatMap((row) => {
          const thread = threads.projection(row.id)?.thread;
          const share = thread?.guestShare;
          return thread === undefined ||
            share == null ||
            Date.parse(share.expiresAt) <= DateTime.toEpochMillis(now)
            ? []
            : [{ thread, share }];
        })
        .toSorted((left, right) => right.share.expiresAt.localeCompare(left.share.expiresAt))
        .map(({ thread, share }) => ({
          threadId: thread.id,
          shareId: share.id,
          title: thread.title,
          guestName: share.guestName,
          expiresAt: share.expiresAt,
        })),
    ).pipe(Effect.map((shares) => ({ shares }))),
  );

  return { redeems, created, listed, streams, histories };
};

export type FakeGuests = ReturnType<typeof install>;
