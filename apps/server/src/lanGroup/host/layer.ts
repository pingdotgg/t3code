import {
  type LanGroupCommand,
  LanGroupError,
  type LanGroupId,
  type LanGroupListResult,
  type LanGroupStreamItem,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { isLanGroupJobEvent, LanGroupJobs, LanGroupPersonalAi } from "../ports/LanGroupAi.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import { LanGroupClient } from "../ports/LanGroupClient.ts";
import { LanGroupUplink } from "../ports/LanGroupUplink.ts";
import * as GroupPort from "./GroupPort.ts";
import * as HostStore from "./HostStore.ts";
import * as MemberLinks from "./MemberLinks.ts";

/**
 * Host line ① owns this directory; keep both export names. `layerBus` provides LanGroupBus (and
 * the host store behind it) from platform services only. `layerHost` provides LanGroupClient and
 * runs the group port, member links, dispatch and uplink routes, using every other lanGroup port.
 */
export const layerBus = Layer.effect(
  LanGroupBus,
  Effect.gen(function* () {
    return (yield* HostStore.LanGroupHostStore).bus;
  }),
).pipe(Layer.provideMerge(HostStore.layer));

const PORT_RETRY = Duration.seconds(30);

const notFound = new LanGroupError({
  message: "This machine neither hosts nor joined that group.",
  code: "not-found",
});

const makeClient = Effect.gen(function* () {
  const store = yield* HostStore.LanGroupHostStore;
  const port = yield* GroupPort.LanGroupPort;
  const links = yield* MemberLinks.LanGroupMemberLinks;
  const jobs = yield* LanGroupJobs;
  const personalAi = yield* LanGroupPersonalAi;
  const uplink = yield* LanGroupUplink;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const { dispatcher } = port;

  const owner = Effect.fn("LanGroupClient.owner")(function* (groupId: LanGroupId) {
    const member = yield* store.member(groupId, yield* store.bus.ownerMemberId(groupId));
    return member ?? (yield* notFound);
  });
  const hostedCommand = (groupId: LanGroupId, requestId: string, command: LanGroupCommand) =>
    owner(groupId).pipe(
      Effect.flatMap((caller) => dispatcher.dispatch(caller, requestId, command)),
    );
  const uplinkRequestId = random.uuidV4().pipe(Effect.map((id) => `uplink:${id}`));

  // Files are read as this machine's member: the owner here, the joined member over its link.
  yield* uplink.registerLocal(
    store.bus.isHosted,
    (groupId, command) =>
      Effect.flatMap(uplinkRequestId, (requestId) => hostedCommand(groupId, requestId, command)),
    (groupId, attachmentId) =>
      owner(groupId).pipe(
        Effect.flatMap((caller) => store.readAttachment(groupId, attachmentId, caller.memberId)),
      ),
  );
  yield* uplink.registerRemote(
    (groupId, command) =>
      Effect.flatMap(uplinkRequestId, (requestId) => links.command(groupId, requestId, command)),
    links.attachment,
  );

  // Job events for the owner's machine (the group AI, or the owner's own AI) go to its executor.
  const ownerEvents = yield* PubSub.subscribe(store.hub);
  yield* Effect.forkIn(
    Effect.forever(
      Effect.gen(function* () {
        const item = yield* PubSub.take(ownerEvents);
        const { event } = item;
        if (item.to === null || !isLanGroupJobEvent(event)) return;
        const ownerId = yield* store.bus.ownerMemberId(item.groupId).pipe(Effect.option);
        if (ownerId._tag === "Some" && ownerId.value === item.to) {
          yield* jobs.receive(item.groupId, event);
        }
      }),
    ),
    scope,
  );

  const hosted = yield* store.hostedGroups().pipe(Effect.orElseSucceed(() => []));
  if (hosted.length > 0) {
    yield* Effect.forkIn(
      port.ensureRunning().pipe(Effect.retry(Schedule.spaced(PORT_RETRY)), Effect.ignore),
      scope,
    );
  }
  // Also resends the owner's own undecided offers, in case one was lost when the server stopped.
  for (const group of hosted) {
    yield* Effect.forkIn(
      jobs
        .offerReady(group.groupId)
        .pipe(
          Effect.andThen(jobs.resendPending(group.groupId, group.ownerMemberId)),
          Effect.ignore,
        ),
      scope,
    );
  }

  const listNow = Effect.fn("LanGroupClient.listNow")(function* (pendingAiRequests: number) {
    const groups = yield* Effect.forEach(yield* store.hostedGroups(), (group) =>
      store.unreadCounts(group.groupId, group.ownerMemberId).pipe(
        Effect.map((counts) => ({
          groupId: group.groupId,
          name: group.name,
          role: "owner" as const,
          connection: "connected" as const,
          ...counts,
        })),
      ),
    );
    return {
      groups: [...groups, ...links.summaries()],
      pendingAiRequests,
    } satisfies LanGroupListResult;
  });

  const hostedStream = (groupId: LanGroupId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const caller = yield* owner(groupId);
        // Subscribed before the snapshot; the client drops events the snapshot already has.
        const subscription = yield* PubSub.subscribe(store.hub);
        const snapshot = yield* dispatcher.snapshot(caller);
        const head: ReadonlyArray<LanGroupStreamItem> = [
          { type: "connection", state: "connected" },
          { type: "snapshot", snapshot },
        ];
        return Stream.concat(
          Stream.fromIterable(head),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (item) =>
                item.groupId === groupId &&
                (item.to === null || item.to === caller.memberId) &&
                item.seq > snapshot.lastSeq,
            ),
            Stream.map((item): LanGroupStreamItem => ({
              type: "event",
              envelope: { seq: item.seq, event: item.event },
            })),
          ),
        );
      }),
    );

  return LanGroupClient.of({
    list: () =>
      Stream.unwrap(
        Effect.sync(() => {
          let pending = 0;
          const pendingRequests = personalAi.subscribe().pipe(
            Stream.tap((state) =>
              Effect.sync(() => {
                pending = state.requests.filter((request) => request.status === "pending").length;
              }),
            ),
            Stream.as(undefined),
            Stream.catch(() => Stream.empty),
          );
          return Stream.mergeAll(
            [
              Stream.succeed(undefined),
              Stream.fromPubSub(store.hub).pipe(Stream.as(undefined)),
              Stream.fromPubSub(links.changes),
              pendingRequests,
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Stream.mapEffect(() => listNow(pending)),
            Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
          );
        }),
      ),
    create: Effect.fn("LanGroupClient.create")(function* (input) {
      yield* port.ensureRunning();
      const group = yield* store.createGroup(input);
      return { groupId: group.groupId };
    }),
    join: Effect.fn("LanGroupClient.join")(function* (input) {
      return { groupId: yield* links.join(input) };
    }),
    leave: Effect.fn("LanGroupClient.leave")(function* (input) {
      if (yield* store.bus.isHosted(input.groupId)) {
        return yield* new LanGroupError({
          message: "The owner cannot leave a group it hosts.",
          code: "invalid",
        });
      }
      yield* links.leave(input.groupId);
      return {};
    }),
    subscribe: (input) =>
      Stream.unwrap(
        Effect.map(store.bus.isHosted(input.groupId), (hostedHere) =>
          hostedHere ? hostedStream(input.groupId) : links.subscribe(input.groupId),
        ),
      ),
    command: Effect.fn("LanGroupClient.command")(function* (input) {
      if (yield* store.bus.isHosted(input.groupId)) {
        return yield* hostedCommand(input.groupId, input.requestId, input.command);
      }
      if (!links.has(input.groupId)) return yield* notFound;
      return yield* links.command(input.groupId, input.requestId, input.command);
    }),
  });
});

export const layerHost = Layer.effect(LanGroupClient, makeClient).pipe(
  Layer.provideMerge(Layer.mergeAll(GroupPort.layer, MemberLinks.layer)),
);
