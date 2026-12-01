import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  OrchestrationV2ThreadStreamItem,
  PeerLinkThreadReadError,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as ClusterRegistry from "./ClusterRegistry.ts";
import * as ThreadCopies from "./ThreadCopies.ts";

const owner = EnvironmentId.make("environment-pc");
const threadId = ThreadId.make("thread:pc");
const input = { environmentId: owner, threadId };
const projection = idleThreadProjection({
  ...liveThreadShell(threadId, { activeRunId: null }),
  title: "On the PC",
});
const COPIED_AT = 1_764_000_000_000;

const encodeItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const event = (sequence: number): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.archived",
    threadId,
    occurredAt: DateTime.makeUnsafe(0),
    payload: projection.thread,
  },
});

const failure = (reason: PeerLinkThreadReadError["reason"]) =>
  new PeerLinkThreadReadError({ reason, label: "PC", message: `PC: ${reason}` });

/** A copy of the PC's thread on disk, as an earlier run of this host left it. */
const writeCopy = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const dir = path.join(
    config.stateDir,
    "thread-copies",
    encodeURIComponent(owner),
    encodeURIComponent(threadId),
  );
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(dir, "meta.json"),
    JSON.stringify({
      environmentId: owner,
      threadId,
      sourceUpdatedAt: "2026-12-01T10:00:00.000Z",
      copiedAt: COPIED_AT,
      goneAt: null,
    }),
  );
  yield* fs.writeFileString(
    path.join(dir, "snapshot.json"),
    encodeItem({ kind: "snapshot", snapshotSequence: 7, projection }),
  );
  // Event 6 predates the snapshot, as after a crash between writing it and clearing old events.
  yield* fs.writeFileString(
    path.join(dir, "events.jsonl"),
    `${encodeItem(event(6))}\n${encodeItem(event(8))}\n`,
  );
});

const withCopies = <A, E>(
  owner: Ref.Ref<Stream.Stream<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>>,
  use: (copies: ThreadCopies.ThreadCopies["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.andThen(
    writeCopy,
    // The layer reads the copies on disk when it starts, so it starts after they are written.
    Effect.flatMap(ThreadCopies.ThreadCopies, use).pipe(
      Effect.provide(
        ThreadCopies.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ClusterRegistry.ClusterRegistry, {
                client: Option.some({
                  heartbeat: () => Effect.die("unused"),
                  hosts: Effect.die("unused"),
                  // Nothing to sync, so the test sees only what is on disk.
                  lastHosts: Effect.succeedNone,
                  leases: Effect.die("unused"),
                  acquire: () => Effect.die("unused"),
                  readState: () => Effect.die("unused"),
                  writeState: () => Effect.die("unused"),
                }),
              }),
              Layer.succeed(PeerThreadRelay.PeerThreadRelay, {
                subscribe: () => Stream.unwrap(Ref.get(owner)),
                historyPage: () => Effect.die("unused"),
                item: () => Effect.die("unused"),
              }),
              Layer.mock(PeerLinks.PeerLinks)({
                enabled: Effect.succeed(true),
                names: Effect.succeed([]),
              }),
              Layer.mock(ServerEnvironment.ServerEnvironment)({}),
            ),
          ),
        ),
      ),
    ),
  );

const run = <A, E>(
  body: Effect.Effect<A, E, ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path>,
) =>
  body.pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-copies-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

describe("ThreadCopies.subscribe", () => {
  it.effect("answers from the copy, marked as one, while the owner does not", () =>
    run(
      Effect.gen(function* () {
        const ownerStream = yield* Ref.make(
          Stream.fail(failure("unreachable")) as Stream.Stream<
            OrchestrationV2ThreadStreamItem,
            PeerLinkThreadReadError
          >,
        );
        const items = yield* withCopies(ownerStream, (copies) =>
          copies.subscribe(input).pipe(Stream.take(2), Stream.runCollect),
        );
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({
          kind: "snapshot",
          snapshotSequence: 7,
          copy: { copiedAt: COPIED_AT },
          projection: { thread: { title: "On the PC" } },
        });
        expect(items[1]).toMatchObject({ kind: "event", sequence: 8 });
      }),
    ),
  );

  it.effect("passes the owner's own answer through, and its refusals too", () =>
    run(
      Effect.gen(function* () {
        const live: OrchestrationV2ThreadStreamItem = {
          kind: "snapshot",
          snapshotSequence: 9,
          projection,
        };
        const ownerStream = yield* Ref.make(
          Stream.make(live) as Stream.Stream<
            OrchestrationV2ThreadStreamItem,
            PeerLinkThreadReadError
          >,
        );
        yield* withCopies(ownerStream, (copies) =>
          Effect.gen(function* () {
            const answered = yield* copies.subscribe(input).pipe(Stream.runCollect);
            expect(answered).toEqual([live]);

            yield* Ref.set(ownerStream, Stream.fail(failure("thread_not_found")));
            const refused = yield* copies.subscribe(input).pipe(Stream.runCollect, Effect.flip);
            expect(refused.reason).toBe("thread_not_found");
          }),
        );
      }),
    ),
  );
});
