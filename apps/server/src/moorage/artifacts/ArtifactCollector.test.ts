import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import {
  makeDynamicToolItem,
  makePersistenceLayers,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ArtifactCollector from "./ArtifactCollector.ts";
import * as ArtifactKeeper from "./ArtifactKeeper.ts";
import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import { layerPlatform, writeFile } from "./artifacts.testkit.ts";

const NOW = DateTime.makeUnsafe("2026-11-01T10:00:00.000Z");
const LATER = DateTime.makeUnsafe("2026-11-01T11:00:00.000Z");
const threadId = ThreadId.make("thread-artifacts");
const projectId = ProjectId.make("project-artifacts");
const runId = RunId.make("run-artifacts");
const agent = { type: "agent", providerInstanceId: ProviderInstanceId.make("claude") } as const;

/** Ids as T3 Code makes them, whose end says which extension the file has. */
const fileIds = {
  answer: "thread-artifacts-00000000-0000-4000-8000-000000000010-csv",
  sent: "thread-artifacts-00000000-0000-4000-8000-000000000011-pdf",
  page: "thread-artifacts-00000000-0000-4000-8000-000000000012-html",
  video: "thread-artifacts-00000000-0000-4000-8000-000000000013-webm",
  copied: "thread-artifacts-00000000-0000-4000-8000-000000000014-html",
  late: "thread-artifacts-00000000-0000-4000-8000-000000000015-html",
  before: "thread-artifacts-00000000-0000-4000-8000-000000000016-html",
  noted: "thread-artifacts-00000000-0000-4000-8000-000000000017-html",
  event: "thread-artifacts-00000000-0000-4000-8000-000000000018-html",
  retried: "thread-artifacts-00000000-0000-4000-8000-000000000019-html",
  live: "thread-artifacts-00000000-0000-4000-8000-000000000020-html",
  photo: "thread-artifacts-00000000-0000-4000-8000-000000000021",
};

const stores = makePersistenceLayers();
/** T3 Code's side, which stays while Moorage Next's part stops and starts again. */
const layerT3 = Layer.mergeAll(
  stores.layerAll,
  ProjectStore.layer.pipe(Layer.provide(stores.layerDatabase)),
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () =>
      Effect.succeed({
        canonicalKey: "github.com/Acme/App",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/Acme/App.git",
        },
      }),
  }),
).pipe(Layer.provideMerge(layerPlatform));

const layerOurs = ArtifactCollector.layer.pipe(
  Layer.provideMerge(ArtifactKeeper.layer),
  Layer.provideMerge(ArtifactStore.layer),
  Layer.provide(ArtifactOrigin.layer),
  Layer.provide(MoorageDatabase.layer),
);
/** One life of the server: what it did not finish before the end is lost from memory. */
const serverRun = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(Effect.provide(layerOurs, { local: true }));

const catchUp = Effect.gen(function* () {
  const collector = yield* ArtifactCollector.ArtifactCollector;
  const keeper = yield* ArtifactKeeper.ArtifactKeeper;
  yield* collector.catchUp;
  yield* keeper.drain;
});

const listed = Effect.gen(function* () {
  const store = yield* ArtifactStore.ArtifactStore;
  return (yield* store.list({})).artifacts.toReversed();
});

const contentOf = Effect.fnUntraced(function* (number: number) {
  const store = yield* ArtifactStore.ArtifactStore;
  const file = yield* store.fileOf(number);
  return yield* (yield* FileSystem.FileSystem).readFileString(file!.path);
});

const attachmentPath = Effect.fnUntraced(function* (fileName: string) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(attachmentsDir, fileName);
});

const write = Effect.fnUntraced(function* (...events: ReadonlyArray<OrchestrationV2DomainEvent>) {
  yield* (yield* EventSink.EventSinkV2).write({ events });
});

const itemEvent = (item: OrchestrationV2TurnItem, key = "") =>
  turnItemUpdatedEvent(`event:${item.id}${key}`, item);

const itemBase = (id: string, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: NOW,
  completedAt: NOW,
  updatedAt: NOW,
});

const reply = (id: string, text: string) =>
  ({
    ...itemBase(id, 2),
    type: "assistant_message",
    messageId: MessageId.make(`message:${id}`),
    text,
    streaming: false,
  }) satisfies OrchestrationV2TurnItem;

const pageItem = (attachmentId: string) =>
  makeDynamicToolItem(threadId, TurnItemId.make(`item:${attachmentId}`), NOW, {
    runId,
    toolName: "mcp__t3-code__html_render",
    output: [
      {
        type: "text",
        text: JSON.stringify({ htmlRender: { attachmentId, title: "Prices", height: 300 } }),
      },
    ],
  });

/** A project with one thread at work, in a folder of its own. */
const seedThread = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const workspaceRoot = path.join(baseDir, "workspace");
  yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    sequence: 0,
    eventId: EventId.make("seed:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: DateTime.formatIso(NOW),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "App",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(NOW),
      updatedAt: DateTime.formatIso(NOW),
    },
  });
  yield* write(
    threadCreatedEvent("seed:thread", makeThread(threadId, NOW, { projectId, title: "Pricing" })),
    runEvent(
      "seed:run",
      "run.created",
      makeRun(threadId, runId, NOW, {
        status: "running",
        providerInstanceId: agent.providerInstanceId,
      }),
    ),
  );
  return workspaceRoot;
});

describe("ArtifactCollector", () => {
  it.effect("keeps what people and agents put into messages, and who made it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      const workspaceRoot = yield* seedThread;
      yield* serverRun(catchUp);
      yield* writeFile(yield* attachmentPath(`${fileIds.photo}.png`), "photo");
      yield* writeFile(yield* attachmentPath(`${fileIds.answer}.csv`), "a,b");
      yield* writeFile(yield* attachmentPath(`${fileIds.sent}.pdf`), "pdf");
      yield* writeFile(yield* attachmentPath(`${fileIds.page}.html`), "<p>prices</p>");
      yield* writeFile(yield* attachmentPath(`${fileIds.video}.webm`), "video");
      yield* writeFile(`${workspaceRoot}/shots/after.png`, "shown");
      const question = {
        ...itemBase("question", 3),
        type: "user_input_request" as const,
        requestId: RuntimeRequestId.make("request"),
        questions: [],
        questionAnswer: {
          requestId: "request",
          answers: {},
          attachmentsByQuestionId: {
            one: [
              {
                type: "file" as const,
                id: fileIds.answer,
                name: "answer.csv",
                mimeType: "text/csv",
                sizeBytes: 3,
              },
            ],
          },
        },
      };
      yield* write(
        itemEvent({
          ...itemBase("asked", 1),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message:asked"),
          inputIntent: "turn_start",
          text: "Like this",
          attachments: [
            {
              type: "image",
              id: fileIds.photo,
              name: "photo.png",
              mimeType: "image/png",
              sizeBytes: 5,
              source: {
                kind: "snap-shot",
                capturedAt: "2026-11-01T10:00:00.000Z",
                appName: "Firefox",
                windowTitle: "Pricing - Acme",
              },
            },
          ],
        }),
        itemEvent(question),
        itemEvent({
          ...reply("sent", "Here is the report"),
          attachments: [
            {
              type: "file",
              id: fileIds.sent,
              name: "Report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 3,
            },
          ],
        }),
        itemEvent(
          reply(
            "shown",
            "![After](shots/after.png) ![Web](https://example.com/a.png) ![Gone](gone.png)",
          ),
        ),
        itemEvent(pageItem(fileIds.page)),
        itemEvent(
          makeDynamicToolItem(threadId, TurnItemId.make("recorded"), NOW, {
            runId,
            toolName: "mcp__t3-code__preview_recording_stop",
            output: [{ type: "text", text: JSON.stringify({ id: fileIds.video }) }],
          }),
        ),
        // Only looked at: an agent reading a picture makes no artifact.
        itemEvent(
          makeDynamicToolItem(threadId, TurnItemId.make("looked"), NOW, {
            toolName: "Read",
            input: { file_path: `${workspaceRoot}/shots/after.png` },
          }),
        ),
      );

      yield* serverRun(
        Effect.gen(function* () {
          yield* catchUp;
          const artifacts = yield* listed;
          assert.deepStrictEqual(
            artifacts.map(({ kind, title, madeBy }) => [kind, title, madeBy]),
            [
              ["snap", "photo.png", { type: "person" }],
              ["data", "answer.csv", { type: "person" }],
              ["document", "Report.pdf", agent],
              ["picture", "after.png", agent],
              ["page", "Prices", agent],
              ["video", "Browser recording", agent],
            ],
          );
          assert.deepInclude(artifacts[0], {
            messageId: MessageId.make("message:asked"),
            runId,
            projectId,
            repositoryKey: "github.com/acme/app",
            madeAt: "2026-11-01T10:00:00.000Z",
            thread: { id: threadId, title: "Pricing", exists: true },
          });
          assert.strictEqual(yield* contentOf(artifacts[3]!.number), "shown");
          const store = yield* ArtifactStore.ArtifactStore;
          assert.deepStrictEqual((yield* store.get(artifacts[0]!.number)).facts, [
            ["Taken from", "Firefox"],
            ["Window", "Pricing - Acme"],
          ]);

          // The same item again, as after a restart that read it twice.
          yield* write(itemEvent(pageItem(fileIds.page), ":again"));
          yield* catchUp;
          assert.lengthOf(yield* listed, 6);
        }),
      );
    }).pipe(Effect.provide(layerT3)),
  );

  it.effect(
    "keeps a website a reply links to as one artifact, and no folder outside the thread's",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const workspaceRoot = yield* seedThread;
        const { baseDir } = yield* ServerConfig.ServerConfig;
        yield* serverRun(catchUp);
        const site = {
          "index.html": "<title>Prototype</title><a href='cart.html'>Cart</a>",
          "cart.html": "<a href='pay.html'>Pay</a>",
          "pay.html": "<a href='index.html'>Home</a>",
          "js/app.js": "console.log(1)",
          "notes.md": "not a web file",
          ".env": "SECRET=1",
          "node_modules/lib.js": "module",
        };
        for (const [path, content] of Object.entries(site)) {
          yield* writeFile(`${workspaceRoot}/prototype/${path}`, content);
          yield* writeFile(`${baseDir}/elsewhere/${path}`, content);
        }
        yield* writeFile(`${workspaceRoot}/shop/index.html`, "<title>Shop</title>");
        yield* writeFile(`${baseDir}/elsewhere/index.html`, "<title>Elsewhere</title>");
        yield* writeFile(`${workspaceRoot}/app/index.html`, "<div id='root'></div>");
        yield* writeFile(`${workspaceRoot}/app/package.json`, "{}");
        yield* write(
          // An agent names a file either way: as a link, or as a path in code.
          itemEvent(reply("made", "Open `prototype/index.html` to try it.")),
          itemEvent(reply("shop", "The shop is at [Shop](shop/index.html).")),
          itemEvent(reply("again", "Still at [it](prototype/index.html).")),
          itemEvent(
            reply(
              "outside",
              `Also [this](${baseDir}/elsewhere/index.html) and [app](app/index.html).`,
            ),
          ),
        );

        yield* serverRun(
          Effect.gen(function* () {
            yield* catchUp;
            const store = yield* ArtifactStore.ArtifactStore;
            const artifacts = yield* listed;
            assert.deepStrictEqual(
              artifacts.map(({ kind, title, file }) => [kind, title, file?.name]),
              [
                ["website", "Prototype", "index.html"],
                ["website", "Shop", "index.html"],
              ],
            );
            const { number } = artifacts[0]!;
            for (const path of ["index.html", "cart.html", "pay.html", "js/app.js"]) {
              assert.isNotNull(yield* store.siteFileOf(number, path), path);
            }
            for (const path of ["notes.md", ".env", "node_modules/lib.js"]) {
              assert.isNull(yield* store.siteFileOf(number, path), path);
            }
            assert.isNull(yield* store.fileOf(number));
          }),
        );
      }).pipe(Effect.provide(layerT3)),
  );

  it.effect("keeps a page after its thread was deleted, also when the copy came too late", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      yield* seedThread;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* serverRun(
        Effect.gen(function* () {
          const keeper = yield* ArtifactKeeper.ArtifactKeeper;
          yield* catchUp;
          const copied = yield* writeFile(
            yield* attachmentPath(`${fileIds.copied}.html`),
            "copied",
          );
          yield* keeper.capture({
            type: "page",
            threadId,
            attachmentId: fileIds.copied,
            title: "Copied",
          });
          yield* keeper.drain;
          const late = yield* writeFile(yield* attachmentPath(`${fileIds.late}.html`), "late");
          yield* write(itemEvent(pageItem(fileIds.late)), {
            id: EventId.make("deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: LATER,
            payload: makeThread(threadId, NOW, { projectId, title: "Pricing", deletedAt: LATER }),
          });
          // T3 Code deletes the files of a deleted thread before anybody read the last events.
          yield* keeper.beforeDelete([fileIds.copied, fileIds.late]);
          yield* fileSystem.remove(copied, { force: true });
          yield* fileSystem.remove(late, { force: true });
          yield* catchUp;
          const artifacts = yield* listed;
          assert.deepStrictEqual(
            artifacts.map(({ title, thread }) => [title, thread?.exists]),
            [
              ["Copied", false],
              ["Prices", false],
            ],
          );
          assert.strictEqual(yield* contentOf(artifacts[0]!.number), "copied");
          assert.strictEqual(yield* contentOf(artifacts[1]!.number), "late");
        }),
      );
    }).pipe(Effect.provide(layerT3)),
  );

  it.effect("catches up at startup on what a crash left unkept, and only since it exists", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      yield* seedThread;
      const { browserArtifactsDir } = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      yield* writeFile(yield* attachmentPath(`${fileIds.before}.html`), "before");
      yield* write(itemEvent(pageItem(fileIds.before)));
      yield* serverRun(catchUp);

      // Written down, then the server ended before the copy was made.
      yield* serverRun(
        Effect.gen(function* () {
          const store = yield* ArtifactStore.ArtifactStore;
          yield* store.remember([
            {
              key: `attachment:${fileIds.noted}`,
              file: { type: "attachment", attachmentId: fileIds.noted },
              kind: "page",
              title: "Noted",
              fileName: "Noted.html",
              mimeType: "text/html",
              madeBy: "agent",
              madeAt: DateTime.toEpochMillis(NOW),
              threadId,
              makerThreadId: null,
              runId,
              messageId: null,
            },
          ]);
        }),
      );
      yield* writeFile(yield* attachmentPath(`${fileIds.noted}.html`), "noted");
      // An event that nobody read, and files that no event names.
      yield* writeFile(yield* attachmentPath(`${fileIds.event}.html`), "event");
      yield* write(itemEvent(pageItem(fileIds.event)));
      const left = `${threadId}-00000000-0000-4000-8000-000000000001-html.html`;
      yield* writeFile(
        yield* attachmentPath(left),
        '<html><head><title>Left</title><style id="t3-theme"></style></head></html>',
      );
      yield* writeFile(
        path.join(browserArtifactsDir, "browser-screenshot-example-1.png"),
        "screenshot",
      );
      yield* serverRun(
        Effect.gen(function* () {
          yield* catchUp;
          const artifacts = yield* listed;
          assert.deepStrictEqual(
            artifacts.map(({ title, thread }) => [title, thread?.id ?? null]),
            [
              ["Noted", threadId],
              ["Prices", threadId],
              ["Browser picture", null],
              ["Left", threadId],
            ],
          );
          assert.strictEqual(yield* contentOf(artifacts[0]!.number), "noted");
        }),
      );
    }).pipe(Effect.provide(layerT3)),
  );

  it.effect("tries a copy that failed again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      yield* seedThread;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* serverRun(
        Effect.gen(function* () {
          const keeper = yield* ArtifactKeeper.ArtifactKeeper;
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const incoming = (yield* Path.Path).join(stateDir, "moorage", "artifacts", "incoming");
          yield* writeFile(yield* attachmentPath(`${fileIds.retried}.html`), "retried");
          // Nowhere to copy to, as with a full disk.
          yield* fileSystem.remove(incoming, { recursive: true });
          yield* keeper.capture({
            type: "page",
            threadId,
            attachmentId: fileIds.retried,
            title: "Retried",
          });
          yield* keeper.drain;
          assert.lengthOf(yield* listed, 0);

          yield* fileSystem.makeDirectory(incoming);
          yield* TestClock.adjust("30 seconds");
          yield* keeper.drain;
          const [artifact] = yield* listed;
          assert.deepInclude(artifact, { title: "Retried", runId, madeBy: agent });
          assert.strictEqual(yield* contentOf(artifact!.number), "retried");
        }),
      );
    }).pipe(Effect.provide(layerT3)),
  );

  it.effect("follows new events and the thread's name while the server runs", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
      yield* seedThread;
      yield* serverRun(
        Effect.gen(function* () {
          const store = yield* ArtifactStore.ArtifactStore;
          const until = (
            isReached: (artifact: Effect.Success<typeof listed>[number] | undefined) => boolean,
          ) =>
            store.changes.pipe(
              Stream.mapEffect(() => listed),
              Stream.takeUntil(([artifact]) => isReached(artifact)),
              Stream.runDrain,
            );
          yield* (yield* ArtifactCollector.ArtifactCollector).start();
          yield* writeFile(yield* attachmentPath(`${fileIds.live}.html`), "live");
          yield* write(itemEvent(pageItem(fileIds.live)));
          yield* until((artifact) => artifact !== undefined);
          yield* write({
            id: EventId.make("renamed"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: LATER,
            payload: makeThread(threadId, NOW, { projectId, title: "New name" }),
          });
          yield* until((artifact) => artifact?.thread?.title === "New name");
        }).pipe(Effect.scoped),
      );
    }).pipe(Effect.provide(layerT3)),
  );
});
