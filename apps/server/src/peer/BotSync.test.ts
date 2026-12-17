import { makeRun, runEvent } from "../../testkit/PersistenceFixtures.ts";
import { RunId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { botThreadId, EventId, type EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Documents from "./botDocuments.ts";
import * as BotSync from "./BotSync.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const encodePolicy = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const a = descriptorOf("env-a", "Laptop");
const b = descriptorOf("env-b", "Desktop");
const open = Effect.fn("test.openBot")(function* (dir: string, id: EnvironmentId) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const root = path.join(dir, "bot");
  const stateDir = path.join(dir, "data");
  yield* fs.makeDirectory(root, { recursive: true });
  const threadId = botThreadId(id);
  const context = yield* EventSink.layer.pipe(
    Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
    Layer.provideMerge(ThreadCommandExecutor.layer),
    Layer.provide(Sqlite.layerFromPath(path.join(stateDir, "statev2.sqlite"))),
    Layer.build,
  );
  const sink = Context.get(context, EventSink.EventSinkV2);
  const store = Context.get(context, ProjectionStore.ProjectionStoreV2);
  if ((yield* store.getThreadShell(threadId)) === null) {
    const thread = idleThreadProjection(liveThreadShell(threadId, { activeRunId: null })).thread;
    yield* sink.write({
      events: [
        {
          id: EventId.make(`create:${id}`),
          type: "thread.created",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: { ...thread, worktreePath: root },
        },
      ],
    });
  }
  const say = (
    index: number,
    text: string,
    role: "user" | "assistant" = "user",
    prefix = "test",
  ) => {
    const now = DateTime.makeUnsafe(index * 1000);
    const run = makeRun(threadId, RunId.make(`local:${index}`), now, { ordinal: index + 1 });
    const events = importedMessageEvents({
      prefix,
      threadId,
      index,
      ...(index === 0 ? { stableKey: "copied" } : {}),
      message: {
        role,
        text,
        createdAt: DateTime.formatIso(now),
      },
    }).map((event): OrchestrationV2DomainEvent => {
      if (event.type === "message.updated")
        return { ...event, runId: run.id, payload: { ...event.payload, runId: run.id } };
      if (event.type === "turn-item.updated")
        return { ...event, runId: run.id, payload: { ...event.payload, runId: run.id } };
      return event;
    });
    return sink.write({ events: [runEvent(`run:${index}`, "run.created", run), ...events] });
  };
  const texts = store
    .getThreadSnapshotWindow(threadId, { rowLimit: 20, pruneOffWindowMessages: true })
    .pipe(
      Effect.map(({ projection }) => projection),
      Effect.map((p) => {
        expect(p.runs.every((run) => run.id.startsWith("local:"))).toBe(true);
        expect(p.providerSessions).toHaveLength(0);
        return p.visibleTurnItems
          .flatMap(({ item }) =>
            item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
          )
          .sort();
      }),
    );
  const replica = yield* BotSync.makeReplica({
    id,
    dir: stateDir,
    root,
    ensureThread: Effect.die("unexpected launch"),
  }).pipe(Effect.provide(context));
  return { context, say, texts, replica, file: (name: string) => path.join(root, name) };
});

it.live(
  "joins offline bot branches over one approved link and reopens both stores without replay",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dirA = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const dirB = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const round = (restart: boolean) =>
        Effect.scoped(
          Effect.gen(function* () {
            const left = yield* open(dirA, a.environmentId);
            const right = yield* open(dirB, b.environmentId);
            const folder = right.file("");
            const peer = yield* servePeer(
              b,
              Layer.empty,
              BotSync.route.pipe(
                Layer.provide(
                  Layer.effect(
                    BotSync.BotSync,
                    BotSync.make({
                      stateDir: (yield* Path.Path).join(dirB, "data"),
                      botFolder: Effect.succeedSome(folder),
                      ensureThread: Effect.die("unexpected launch"),
                    }),
                  ).pipe(Layer.provide(Layer.succeedContext(right.context))),
                ),
              ),
            );
            const links = yield* PeerLinks.PeerLinks;
            yield* linkTo(links, peer, "full-access");
            const sync = left.replica
              .sync(b.environmentId)
              .pipe(Effect.provide(FetchHttpClient.layer));
            expect(yield* Effect.flip(sync)).toBeDefined();
            const sessionId = (yield* peer.linkedSessions)[0]!.sessionId;
            const policyFile = (yield* Path.Path).join(dirB, "data", "bot-sync.jsonc");
            const approve = (sessionId: string) =>
              fs.writeFileString(
                policyFile,
                encodePolicy({
                  folder,
                  inbound: [{ environmentId: a.environmentId, sessionId }],
                  outbound: [],
                }),
              );
            yield* approve("wrong-session");
            expect(yield* Effect.flip(sync)).toBeInstanceOf(BotSync.Refused);
            yield* approve(sessionId);
            if (!restart) {
              yield* left.say(0, "common");
              yield* right.say(0, "common");
              yield* right.say(1, "before pairing");
              for (const name of ["note.md", "delete.txt", "keep.txt", "draft.txt"])
                yield* fs.writeFileString(left.file(name), "base");
              yield* fs.writeFileString(left.file(".env"), "private");
              yield* fs.writeFileString(left.file("AGENTS.md"), "instructions");
              yield* fs.writeFileString(left.file("key.txt"), "api_key=private");
              yield* fs.symlink(dirB, left.file("outside"));
              yield* sync;
              expect(yield* right.texts).toEqual(["before pairing", "common"]);
              expect(yield* left.texts).toEqual(yield* right.texts);
              expect(yield* fs.readFileString(right.file("note.md"))).toBe("base");
              for (const name of [".env", "AGENTS.md", "key.txt", "outside"])
                expect(yield* fs.exists(right.file(name))).toBe(false);
              yield* fs.writeFileString(left.file("draft.txt"), "api_key=hidden");
              yield* fs.remove(policyFile);
              yield* left.say(2, "offline A");
              yield* right.say(3, "offline B", "assistant");
              yield* right.say(
                4,
                "private progress",
                "assistant",
                "native-item:message%3Athinking%3A1",
              );
              yield* fs.writeFileString(left.file("note.md"), "left");
              yield* fs.writeFileString(right.file("note.md"), "right");
              yield* fs.remove(left.file("delete.txt"));
              yield* fs.remove(right.file("keep.txt"));
              yield* fs.writeFileString(left.file("keep.txt"), "edited");
              yield* fs.writeFileString(right.file("from-b.txt"), "new");
              expect(yield* Effect.flip(sync)).toBeInstanceOf(BotSync.Refused);
              expect(yield* left.texts).not.toContain("offline B");
              yield* approve(sessionId);
            }
            yield* sync;
            expect(yield* fs.readFileString(right.file("draft.txt"))).toBe("base");
            yield* sync;
            for (const side of [left, right]) {
              expect(yield* side.texts).toEqual([
                "before pairing",
                "common",
                "offline A",
                "offline B",
                ...(side === right ? ["private progress"] : []),
              ]);
              expect(yield* fs.exists(side.file("delete.txt"))).toBe(false);
              expect(yield* fs.readFileString(side.file("keep.txt"))).toBe("edited");
              expect(yield* fs.readFileString(side.file("from-b.txt"))).toBe("new");
              const notes = (yield* fs.readDirectory(side.file(""))).filter((name) =>
                name.startsWith("note"),
              );
              expect(
                (yield* Effect.forEach(notes, (name) => fs.readFileString(side.file(name)))).sort(),
              ).toEqual(["left", "right"]);
            }
          }).pipe(
            Effect.provide(
              Layer.merge(layerLinkingEnvironment(a), Layer.fresh(NodeHttpServer.layerTest)),
            ),
          ),
        );
      yield* round(false);
      yield* round(true);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("rejects links, traversal, agent config and stale changes on receipt", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const root = path.join(dir, "bot");
    yield* fs.makeDirectory(root);
    yield* fs.symlink(dir, path.join(root, "link"));
    yield* fs.writeFileString(path.join(root, "edited.md"), "changed");
    for (const name of [
      "../escape.txt",
      "link/escape.txt",
      ".claude/settings.json",
      "AGENTS.md",
      "tool.sh",
      "edited.md",
    ]) {
      const result = yield* Effect.result(
        Effect.tryPromise({
          try: () => Documents.apply(root, dir, [{ path: name, expected: null, text: "received" }]),
          catch: (cause) => new BotSync.Refused({ cause }),
        }),
      );
      expect(result._tag).toBe("Failure");
    }
    expect(yield* fs.exists(path.join(dir, "escape.txt"))).toBe(false);
    expect(yield* fs.readFileString(path.join(root, "edited.md"))).toBe("changed");
  }).pipe(Effect.provide(NodeServices.layer)),
);
