import {
  EnvironmentId,
  OrchestrationV2ThreadStreamItem,
  type PeerLinkThreadInput,
  type PeerLinkThreadReadError,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import type { PlatformError } from "effect/PlatformError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import { forkParked } from "../serverActivation.ts";
import * as ClusterRegistry from "./ClusterRegistry.ts";
import { clusterHosts } from "./clusterModel.ts";
import { copyKey, type CopyState, type CopyTarget, planCopies } from "./threadCopyModel.ts";

/**
 * Copies of the open threads of the hosts this one is linked to (gils-studio/t3code#212), so a
 * client can still read a thread while its own host is down: the link's thread read answers from
 * the copy when the owner does not, and switches back once the owner answers again.
 */
export class ThreadCopies extends Context.Service<
  ThreadCopies,
  {
    /** The thread through its link, or this host's copy of it while the owner does not answer. */
    readonly subscribe: (
      input: PeerLinkThreadInput,
    ) => Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
  }
>()("t3/cluster/ThreadCopies") {}

const ROUND_INTERVAL = Duration.seconds(30);
/** Heartbeats come every two minutes; a host list older than this means the cluster is not heard. */
const HOSTS_STALE_MS = 10 * 60_000;
const FETCHES_PER_ROUND = 8;
const FETCH_TIMEOUT = Duration.seconds(60);
/** A followed thread starts over from a fresh snapshot once its events pass this. */
const EVENT_BYTES_LIMIT = 4 * 1024 * 1024;
/** While a reader is on a copy, the owner is asked again this often. */
const COPY_RECHECK = Duration.seconds(30);
/** The failures a copy answers for; a refusal or a deleted thread is the owner's real answer. */
const COPY_FALLBACK_REASONS = new Set(["unreachable", "expired", "unknown_link"]);

const ItemJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const encodeItem = Schema.encodeEffect(ItemJson);
const decodeItem = Schema.decodeUnknownOption(ItemJson);
const CopyMeta = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  sourceUpdatedAt: Schema.String,
  copiedAt: Schema.Number,
  goneAt: Schema.NullOr(Schema.Number),
});
const MetaJson = Schema.fromJsonString(CopyMeta);
const decodeMeta = Schema.decodeUnknownOption(MetaJson);
const encodeMeta = Schema.encodeSync(MetaJson);

interface CopyRead {
  readonly copiedAt: number;
  readonly items: ReadonlyArray<OrchestrationV2ThreadStreamItem>;
}

class CompactCopy extends Schema.TaggedError<CompactCopy>()("CompactCopy", {}) {}

const passThrough = Effect.gen(function* () {
  const relay = yield* PeerThreadRelay.PeerThreadRelay;
  return ThreadCopies.of({ subscribe: relay.subscribe });
});

const make = Effect.gen(function* () {
  const registry = yield* ClusterRegistry.ClusterRegistry;
  const config = yield* ServerConfig.ServerConfig;
  // Dev servers run on copies of real threads and never join the cluster.
  if (Option.isNone(registry.client) || config.devUrl !== undefined) return yield* passThrough;
  const client = registry.client.value;
  const relay = yield* PeerThreadRelay.PeerThreadRelay;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(config.stateDir, "thread-copies");

  const copies = new Map<string, CopyState>();
  const dirtyMeta = new Set<string>();
  const eventBytes = new Map<string, number>();
  const followers = yield* FiberMap.make<string>();

  const dirOf = (copy: { readonly environmentId: string; readonly threadId: string }) =>
    path.join(root, encodeURIComponent(copy.environmentId), encodeURIComponent(copy.threadId));
  const writeAtomically = (file: string, data: string) =>
    fs.writeFileString(`${file}.tmp`, data).pipe(Effect.andThen(fs.rename(`${file}.tmp`, file)));
  const writeMeta = (copy: CopyState) =>
    writeAtomically(path.join(dirOf(copy), "meta.json"), encodeMeta(copy));

  const load = Effect.gen(function* () {
    yield* fs.makeDirectory(root, { recursive: true });
    for (const environmentDir of yield* fs.readDirectory(root)) {
      const threadDirs = yield* fs
        .readDirectory(path.join(root, environmentDir))
        .pipe(Effect.orElseSucceed(() => []));
      for (const threadDir of threadDirs) {
        const meta = yield* fs
          .readFileString(path.join(root, environmentDir, threadDir, "meta.json"))
          .pipe(Effect.map(decodeMeta), Effect.orElseSucceed(Option.none));
        if (Option.isSome(meta)) copies.set(copyKey(meta.value), meta.value);
      }
    }
  }).pipe(Effect.ignoreCause({ log: true }));
  yield* load;

  const storeSnapshot = Effect.fn("ThreadCopies.storeSnapshot")(function* (
    target: CopyTarget,
    item: OrchestrationV2ThreadStreamItem,
  ) {
    const key = copyKey(target);
    const dir = dirOf(target);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* writeAtomically(path.join(dir, "snapshot.json"), yield* encodeItem(item));
    yield* fs.remove(path.join(dir, "events.jsonl"), { force: true });
    eventBytes.set(key, 0);
    const copy: CopyState = {
      environmentId: target.environmentId,
      threadId: target.threadId,
      sourceUpdatedAt: target.updatedAt,
      copiedAt: yield* Clock.currentTimeMillis,
      goneAt: copies.get(key)?.goneAt ?? null,
    };
    copies.set(key, copy);
    yield* writeMeta(copy);
    dirtyMeta.delete(key);
  });

  const storeEvent = Effect.fn("ThreadCopies.storeEvent")(function* (
    target: CopyTarget,
    item: OrchestrationV2ThreadStreamItem,
  ) {
    const key = copyKey(target);
    const copy = copies.get(key);
    // Events only make sense after the snapshot they follow.
    if (copy === undefined) return;
    const line = `${yield* encodeItem(item)}\n`;
    const bytes = (eventBytes.get(key) ?? 0) + line.length;
    if (bytes > EVENT_BYTES_LIMIT) return yield* new CompactCopy();
    yield* fs.writeFileString(path.join(dirOf(target), "events.jsonl"), line, { flag: "a" });
    eventBytes.set(key, bytes);
    copies.set(key, { ...copy, copiedAt: yield* Clock.currentTimeMillis });
    dirtyMeta.add(key);
  });

  const readThread = (target: CopyTarget) =>
    relay.subscribe({
      environmentId: EnvironmentId.make(target.environmentId),
      threadId: ThreadId.make(target.threadId),
    });

  /** Follows a working thread live; ends when the owner stops answering or events need compacting. */
  const follow = (target: CopyTarget) =>
    readThread(target).pipe(
      Stream.runForEach((item) =>
        item.kind === "snapshot"
          ? storeSnapshot(target, item)
          : item.kind === "event"
            ? storeEvent(target, item)
            : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logDebug("thread copies: stopped following", {
          environmentId: target.environmentId,
          threadId: target.threadId,
          cause,
        }),
      ),
    );

  const fetchOnce = (target: CopyTarget) =>
    readThread(target).pipe(
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.runHead,
      Effect.timeout(FETCH_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (item) => storeSnapshot(target, item),
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logDebug("thread copies: could not copy a thread", {
          environmentId: target.environmentId,
          threadId: target.threadId,
          cause,
        }),
      ),
    );

  const removeCopy = Effect.fn("ThreadCopies.removeCopy")(function* (key: string) {
    const copy = copies.get(key);
    yield* FiberMap.remove(followers, key);
    if (copy === undefined) return;
    copies.delete(key);
    dirtyMeta.delete(key);
    eventBytes.delete(key);
    yield* fs.remove(dirOf(copy), { recursive: true, force: true });
  });

  const setGone = (key: string, goneAt: number | null) => {
    const copy = copies.get(key);
    if (copy === undefined) return;
    copies.set(key, { ...copy, goneAt });
    dirtyMeta.add(key);
  };

  const round = Effect.gen(function* () {
    if (!(yield* links.enabled)) return;
    const listed = yield* client.lastHosts;
    const now = yield* Clock.currentTimeMillis;
    if (Option.isNone(listed) || now - listed.value.at > HOSTS_STALE_MS) return;
    const descriptor = yield* environment.getDescriptor;
    const linked = new Set<string>((yield* links.names).map((link) => link.environmentId));
    const plan = planCopies({
      hosts: clusterHosts(listed.value.hosts, listed.value.now),
      selfEnvironmentId: descriptor.environmentId,
      linked,
      copies: [...copies.values()],
      following: new Set(Array.from(followers, ([key]) => key)),
      now,
    });
    for (const key of plan.unfollow) yield* FiberMap.remove(followers, key);
    for (const target of plan.follow) {
      yield* FiberMap.run(followers, copyKey(target), follow(target), { onlyIfMissing: true });
    }
    for (const key of plan.markGone) setGone(key, now);
    for (const key of plan.markBack) setGone(key, null);
    for (const key of plan.remove) yield* removeCopy(key);
    yield* Effect.forEach(plan.fetch.slice(0, FETCHES_PER_ROUND), fetchOnce, {
      concurrency: 2,
      discard: true,
    });
    for (const key of [...dirtyMeta]) {
      const copy = copies.get(key);
      dirtyMeta.delete(key);
      if (copy !== undefined) yield* writeMeta(copy);
    }
  });

  yield* forkParked(
    round.pipe(
      Effect.catchCause((cause) => Effect.logWarning("thread copies: round failed", { cause })),
      Effect.andThen(Effect.sleep(ROUND_INTERVAL)),
      Effect.forever,
    ),
  );

  const readCopy = Effect.fn("ThreadCopies.readCopy")(
    function* (
      input: PeerLinkThreadInput,
    ): Effect.fn.Return<Option.Option<CopyRead>, PlatformError> {
      const copy = copies.get(copyKey(input));
      if (copy === undefined) return Option.none();
      const dir = dirOf(copy);
      const snapshot = decodeItem(yield* fs.readFileString(path.join(dir, "snapshot.json")));
      if (Option.isNone(snapshot) || snapshot.value.kind !== "snapshot") return Option.none();
      const events = yield* fs
        .readFileString(path.join(dir, "events.jsonl"))
        .pipe(Effect.orElseSucceed(() => ""));
      const after = snapshot.value.snapshotSequence;
      const items: Array<OrchestrationV2ThreadStreamItem> = [
        { ...snapshot.value, copy: { copiedAt: copy.copiedAt } },
      ];
      for (const line of events.split("\n")) {
        if (line === "") continue;
        const event = decodeItem(line);
        // A crash between a new snapshot and clearing its predecessor's events leaves stale ones.
        if (Option.isSome(event) && event.value.kind === "event" && event.value.sequence > after) {
          items.push(event.value);
        }
      }
      return Option.some({ copiedAt: copy.copiedAt, items });
    },
    Effect.orElseSucceed(Option.none<CopyRead>),
  );

  /** Answers from the copy, then asks the owner again; an unchanged copy is not sent twice. */
  const fromCopy = (
    input: PeerLinkThreadInput,
    error: PeerLinkThreadReadError,
    shownCopyAt: number | null,
  ): Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError> =>
    Stream.unwrap(
      Effect.map(readCopy(input), (copy) => {
        if (Option.isNone(copy)) return Stream.fail(error);
        const { copiedAt, items } = copy.value;
        const again = Stream.unwrap(
          Effect.sleep(COPY_RECHECK).pipe(Effect.as(subscribe(input, copiedAt))),
        );
        return copiedAt === shownCopyAt
          ? again
          : Stream.fromIterable(items).pipe(Stream.concat(again));
      }),
    );

  const subscribe = (
    input: PeerLinkThreadInput,
    shownCopyAt: number | null = null,
  ): Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError> =>
    relay
      .subscribe(input)
      .pipe(
        Stream.catch((error) =>
          COPY_FALLBACK_REASONS.has(error.reason)
            ? fromCopy(input, error, shownCopyAt)
            : Stream.fail(error),
        ),
      );

  return ThreadCopies.of({ subscribe: (input) => subscribe(input) });
});

export const layer = Layer.effect(ThreadCopies, make);
