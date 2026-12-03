import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  GitRefName,
  ThreadId,
  TurnItemId,
  type GuestStreamEvent,
  type OrchestrationV2ThreadProjection,
  CheckpointId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  RunId,
  type AssistantCitation,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import type { SendPromptInput } from "./domain/composer/composerSchemas.ts";
import { CiteSelectionReport, WatchCiteSelection } from "./components/thread/mounts.ts";
import { findInRows, findMatchAt } from "./components/thread/threadFind.ts";
import { ThreadTimeline, ThreadTimelineProps } from "./components/thread/ThreadTimeline.ts";
import { projectThreadSnapshot, ThreadRow, type ThreadSnapshot } from "./domain/thread/timeline.ts";
import { AppRoute } from "./routes.ts";
import { GuestView } from "./components/auth/GuestView.ts";
import { ThreadView, ThreadViewProps } from "./components/ThreadView.ts";
import { I18n } from "./i18n/I18n.ts";
import { Toast } from "./ui/index.ts";
import * as ComposerApi from "./services/ComposerApi.ts";
import * as ThreadApi from "./services/ThreadApi.ts";
import { MountPromptEditor } from "./components/composer/promptEditor/PromptEditor.ts";
import { ThreadAsk } from "./components/thread/messages.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import * as OnboardingApiFixtures from "./services/OnboardingApi.test-fixtures.ts";
import * as ComposerApiFixtures from "./services/ComposerApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import { underI18n } from "./i18n/I18n.test-fixtures.ts";

// ThreadView's panels read the UI locale from the I18n owner App puts above them.
const HostedThreadView = Html.component({
  name: "HostedThreadView",
  props: ThreadViewProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => Toast.Provider(h, { children: [ThreadView(h, { props: h.props })] }),
    }),
});

// The timeline takes its footer as a slot, which only a parent can fill.
const HostedTimeline = Html.component({
  name: "HostedTimeline",
  props: ThreadTimelineProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => ThreadTimeline(h, { props: h.props, slots: { footer: null } }),
    }),
});

const testLayer = Layer.mergeAll(
  LayersFixtures.layerMemory.pipe(Layer.provideMerge(T3ServerFixtures.makeMemory())),
  Confirmations.layer,
  ImageLightbox.layer,
  Router.memory({ routes: AppRoute, url: "/" }),
).pipe(Layer.provideMerge(TestHost.layer()));

const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 12, 0, seconds));
const threadId = ThreadId.make("thread-1");

const base = {
  threadId,
  runId: "run-1",
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  status: "completed",
  title: null,
};

const item = (ordinal: number, fields: Record<string, unknown>) => ({
  position: ordinal,
  visibility: "local",
  sourceThreadId: threadId,
  sourceItemId: fields.id,
  item: {
    ...base,
    ordinal,
    startedAt: at(ordinal),
    completedAt: at(ordinal),
    updatedAt: at(ordinal),
    ...fields,
  },
});

const run = (id: string, ordinal: number, status: string, userMessageId: string) => ({
  id,
  threadId,
  ordinal,
  providerInstanceId: "devReplay",
  modelSelection: { instanceId: "devReplay", model: "showcase" },
  providerThreadId: null,
  userMessageId,
  rootNodeId: null,
  activeAttemptId: null,
  status,
  queuePosition: status === "queued" ? 1 : null,
  requestedAt: at(0),
  startedAt: status === "queued" ? null : at(0),
  completedAt: status === "queued" ? null : at(12),
  checkpointId: null,
  contextHandoffId: null,
});

const message = (id: string, runId: string, text: string) => ({
  id,
  threadId,
  runId,
  nodeId: null,
  role: "user",
  text,
  attachments: [],
  streaming: false,
  createdAt: at(0),
  updatedAt: at(0),
  createdBy: "user",
  creationSource: "web",
});

// Only the fields the timeline projection reads.
const projection = {
  thread: {
    id: threadId,
    projectId: "proj-1",
    title: "Timeline thread",
    modelSelection: { instanceId: "devReplay", model: "showcase" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  },
  runs: [run("run-1", 1, "completed", "msg-user"), run("run-2", 2, "queued", "msg-queued")],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [
    message("msg-user", "run-1", "Add a clamp helper"),
    message("msg-queued", "run-2", "Then write the tests"),
  ],
  plans: [],
  turnItems: [],
  checkpointScopes: [{ id: "scope-root", threadId, kind: "root_run" }],
  checkpoints: [
    {
      id: "cp-start",
      threadId,
      scopeId: "scope-root",
      runId: null,
      ordinalWithinScope: 0,
      appRunOrdinal: null,
      status: "ready",
      files: [],
    },
  ],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [
    item(0, {
      id: "user-1",
      type: "user_message",
      messageId: "msg-user",
      inputIntent: "turn_start",
      text: "Add a clamp helper",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    }),
    item(1, {
      id: "cmd-1",
      type: "command_execution",
      input: "ls src",
      output: "math.ts",
      exitCode: 0,
    }),
    item(2, {
      id: "cmd-2",
      type: "command_execution",
      input: "cat src/math.ts",
      output: "",
      exitCode: 0,
    }),
    item(3, {
      id: "answer-1",
      type: "assistant_message",
      messageId: "msg-answer",
      text: "Added clamp to src/math.ts.",
      streaming: false,
    }),
  ],
  updatedAt: at(12),
} as unknown as OrchestrationV2ThreadProjection;

it("leaves a turn of workspace setup, a system notice and its answer unfolded", () => {
  // A Codex turn as the server records it: setup, an MCP notice, the answer and a checkpoint.
  const turn = {
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    messages: [message("msg-user", "run-1", "Reply with pong")],
    visibleTurnItems: [
      item(0, {
        id: "user-1",
        type: "user_message",
        messageId: "msg-user",
        inputIntent: "turn_start",
        text: "Reply with pong",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      item(1, {
        id: "setup-1",
        type: "command_execution",
        title: "Workspace ready",
        input: "Preparing workspace",
        output: "Workspace preparation completed.",
        exitCode: 0,
      }),
      item(2, {
        id: "notice-1",
        type: "system_notice",
        level: "warning",
        message: "The planetscale MCP server is not logged in.",
        providerThreadId: "provider-thread-1",
        mcpSignIn: { server: "planetscale" },
      }),
      item(3, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "pong",
        streaming: false,
      }),
      item(4, {
        id: "checkpoint-1",
        type: "checkpoint",
        checkpointId: "cp-1",
        scopeId: "scope-root",
        files: [],
      }),
    ],
  } as unknown as OrchestrationV2ThreadProjection;
  const rows = projectThreadSnapshot(turn).rows;
  assert.isFalse(rows.some((row) => row._tag === "TurnFold"));
  const notice = rows.find((row) => row._tag === "Notice");
  assert.strictEqual(notice?._tag === "Notice" ? notice.foldId : "missing", null);

  // Older turns paged in without their run record still fold, as apps/web's do.
  const paged = { ...projection, runs: [] } as unknown as OrchestrationV2ThreadProjection;
  assert.isTrue(projectThreadSnapshot(paged).rows.some((row) => row._tag === "TurnFold"));
});

it.effect("folds a finished turn, forks a response, rewinds, and removes a queued message", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    // The server deferred the turn's work behind its first command; opening the fold loads it.
    const deferred = {
      ...projection,
      visibleTurnItems: projection.visibleTurnItems.map((row) =>
        row.sourceItemId === "cmd-1"
          ? {
              ...row,
              item: { ...row.item, deferredWork: { cursor: "c", itemCount: 9, lastOrdinal: 2 } },
            }
          : row,
      ),
    } as OrchestrationV2ThreadProjection;
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    }).pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(deferred) },
          calls,
        }),
      ),
    );

    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.expect(Locator.text("ls src")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Worked for 3s" }));
    yield* play.expect(Locator.text("Ran 2 commands")).toExist();
    yield* play.expect(HtmlLocator.role("status", { name: "Loading work history" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Fork from this response" }));
    yield* play.click(HtmlLocator.role("button", { name: "Edit from here" }));
    yield* play.click(HtmlLocator.role("button", { name: "Rewind and restore files" }));

    yield* play.expect(HtmlLocator.role("region", { name: "1 queued message" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Remove queued message" }));

    assert.deepStrictEqual(yield* Ref.get(calls), [
      { _tag: "loadWork", threadId, anchorIds: [TurnItemId.make("cmd-1")] },
      { _tag: "forkFromRun", threadId, runId: RunId.make("run-1") },
      {
        _tag: "rewind",
        threadId,
        checkpointId: CheckpointId.make("cp-start"),
        restoreFiles: true,
      },
      { _tag: "cancelQueuedRun", threadId, runId: RunId.make("run-2") },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the owner sends a guest's waiting message and stops sharing", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const guestMessageId = GuestMessageId.make("guest-msg-1");
    const shared = {
      ...projection,
      thread: {
        ...projection.thread,
        guestShare: {
          id: "share-1",
          host: "guest.example",
          createdAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2999-01-01T00:00:00.000Z",
          guestName: "Sam",
          messages: [
            {
              id: guestMessageId,
              text: "Can you add a test?",
              status: "pending",
              submittedAt: "2026-01-01T00:01:00.000Z",
            },
          ],
        },
      },
    } as unknown as OrchestrationV2ThreadProjection;
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    }).pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(shared) },
          calls,
        }),
      ),
    );

    yield* play.expect(Locator.text("Sam is a guest")).toExist();
    yield* play.expect(Locator.text("Can you add a test?")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Send message from Sam" }));
    yield* play.click(HtmlLocator.role("button", { name: "Stop sharing" }));

    assert.deepStrictEqual(yield* Ref.get(calls), [
      { _tag: "resolveGuestMessage", threadId, guestMessageId, decision: "send" },
      { _tag: "closeGuestShare", threadId },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("details card shows git's branch", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "/repo",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    }).pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
          vcs: {
            status: {
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: false,
              refName: GitRefName.make("t3/feature"),
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: true,
              aheadCount: 0,
              behindCount: 0,
              pr: null,
            },
          },
        }),
      ),
    );

    yield* play.expect(HtmlLocator.role("button", { name: "Branch: t3/feature" })).toExist();
    yield* play.expect(Locator.text("Detached HEAD")).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("cancelling a title rename returns focus to the thread title", () => {
  // TestHost elements are plain nodes; the fake host keeps the attributes of each focused one.
  const focused: Array<Readonly<Record<string, string>>> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "/repo",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    }).pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
        }),
      ),
    );
    const title = HtmlLocator.role("button", { name: /^Thread actions for/ });
    yield* play.fire(title, "dblclick", {});
    yield* play.keydown(HtmlLocator.label("Thread title"), "Escape");
    yield* play.expect(HtmlLocator.label("Thread title")).toBeAbsent();
    assert.deepStrictEqual(
      focused.map((attrs) => attrs["aria-label"]),
      // The field takes focus as it opens; Escape hands it back to the title.
      ["Thread title", "Thread actions for Timeline thread"],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        testLayer,
        Layer.succeed(Html.Host, {
          focus: (element) =>
            void focused.push((element as unknown as { attrs: Record<string, string> }).attrs),
          blur: () => undefined,
          scrollIntoView: () => undefined,
          measure: () => ({
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
          }),
          select: () => undefined,
          requestSubmit: () => false,
          showPicker: () => false,
        }),
      ),
    ),
  );
});

it.effect("details card hides and restores items from its right-click menu", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "/repo",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    }).pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
          vcs: {
            status: {
              isRepo: true,
              hasPrimaryRemote: true,
              isDefaultRef: false,
              refName: GitRefName.make("t3/feature"),
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              hasUpstream: true,
              aheadCount: 0,
              behindCount: 0,
              pr: null,
            },
          },
        }),
      ),
    );
    const branch = HtmlLocator.role("button", { name: "Branch: t3/feature" });
    const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

    yield* play.fire(branch, "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Branch and pull request" }));
    yield* play.expect(branch).toBeAbsent();

    yield* play.fire(HtmlLocator.role("button", { name: /^Open in/ }), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Reset to default" }));
    yield* play.expect(branch).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it("finds matches in rows the virtual list has not rendered", () => {
  const rows = [
    ThreadRow.UserMessage({
      id: "u1",
      messageId: "u1",
      runId: null,
      text: "Add clamp",
      createdAt: "",
      attachments: [],
      images: [],
      context: [],
      guest: null,
      attribution: null,
      sender: null,
      intent: "",
      rewind: null,
    }),
    ThreadRow.AssistantMessage({
      id: "a1",
      messageId: "a1",
      foldId: null,
      runId: null,
      text: "clamp(1); Clamp(2)",
      streaming: false,
      createdAt: "",
      canFork: false,
    }),
  ];
  const result = findInRows(rows, " CLAMP ");
  assert.strictEqual(result.total, 3);
  assert.deepStrictEqual(findMatchAt(result, 2), { rowId: "a1", occurrence: 1 });
  assert.deepStrictEqual(findMatchAt(result, 0), { rowId: "u1", occurrence: 0 });
});

it("keeps unchanged rows by identity while a response streams", () => {
  const streaming = (text: string) =>
    item(3, {
      id: "answer-1",
      type: "assistant_message",
      messageId: "msg-answer",
      text,
      streaming: true,
    });
  const withAnswer = (text: string) =>
    ({
      ...projection,
      runs: [{ ...projection.runs[0]!, status: "running", completedAt: null }],
      visibleTurnItems: [...projection.visibleTurnItems.slice(0, 3), streaming(text)],
    }) as unknown as OrchestrationV2ThreadProjection;
  // The stream replaces only the item that changed; the others keep their identity.
  const first = withAnswer("Add");
  const before = projectThreadSnapshot(first);
  const after = projectThreadSnapshot({
    ...first,
    visibleTurnItems: [...first.visibleTurnItems.slice(0, 3), streaming("Added")],
  } as unknown as OrchestrationV2ThreadProjection);
  const changed = after.rows.filter((row, index) => row !== before.rows[index]);
  assert.deepStrictEqual(
    changed.map((row) => row._tag),
    ["AssistantMessage", "Working"],
  );
});

it.effect("answers a secret request and loads earlier history", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const snapshot = projectThreadSnapshot(
      {
        ...projection,
        runs: [projection.runs[0]!],
        visibleTurnItems: [
          ...projection.visibleTurnItems,
          item(4, {
            id: "secret-1",
            type: "secret_request",
            label: "OpenAI API key",
            reason: "Needed to call the API.",
            secretStatus: "pending",
          }),
        ],
      } as unknown as OrchestrationV2ThreadProjection,
      { hasEarlier: true, loadingEarlier: false, earlierError: null },
    );
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    }).pipe(
      Effect.provide(ThreadApiFixtures.makeMemory({ snapshots: { [threadId]: snapshot }, calls })),
    );

    yield* play.click(HtmlLocator.role("button", { name: "Load earlier turns" }));
    yield* play.type(HtmlLocator.label("OpenAI API key"), "sk-test");
    yield* play.click(HtmlLocator.role("button", { name: "Save securely" }));

    assert.deepStrictEqual(yield* Ref.get(calls), [
      { _tag: "loadEarlier", threadId },
      {
        _tag: "answerSecret",
        input: {
          threadId,
          turnItemId: TurnItemId.make("secret-1"),
          answer: { type: "save", secret: "sk-test" },
        },
      },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("jumps find straight to an old match and loads turns a jump skipped", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const snapshot = projectThreadSnapshot(
      projection as unknown as OrchestrationV2ThreadProjection,
      {
        hasEarlier: true,
        loadingEarlier: false,
        earlierError: null,
        gaps: [{ seamItemId: "user-1", ordinal: 0 }],
      },
    );
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
      request: { seq: 1, ask: ThreadAsk.Find() },
    }).pipe(
      Effect.provide(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: snapshot },
          calls,
          search: {
            snapshotSequence: 1,
            totalMatches: 2,
            activeIndex: 1,
            match: { entryId: "msg-ancient", runId: null, occurrence: 0 },
          },
        }),
      ),
    );

    yield* play.click(HtmlLocator.role("button", { name: "Load skipped turns" }));
    yield* play.type(HtmlLocator.role("searchbox", { name: "Find in thread" }), "ancient");
    yield* TestClock.adjust("300 millis");
    yield* play.expect(Locator.text("2/2")).toExist();

    assert.deepStrictEqual(yield* Ref.get(calls), [
      { _tag: "loadEarlier", threadId, gapSeamItemId: "user-1" },
      { _tag: "loadEarlier", threadId, throughEntryId: "msg-ancient" },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("shows a guest the read-only timeline with their waiting message", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(underI18n(GuestView), {
      entry: { shareId: GuestShareId.make("share-1"), credential: "share-1.signature" },
    }).pipe(
      Effect.provide(
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          guest: {
            credential: "share-1.signature",
            events: [
              {
                type: "view",
                view: {
                  shareId: "share-1",
                  title: "Timeline thread",
                  guestName: "Ada",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                  model: { driver: null, name: "Showcase" },
                  messages: [
                    {
                      id: "guest-msg-1",
                      text: "Can you add tests too?",
                      status: "pending",
                      submittedAt: "2026-11-01T12:01:00.000Z",
                    },
                  ],
                },
              },
              {
                type: "thread",
                item: {
                  kind: "snapshot",
                  snapshotSequence: 1,
                  projection,
                  hasMoreHistory: true,
                  historyCursor: "cursor-1",
                },
              },
            ] as unknown as ReadonlyArray<GuestStreamEvent>,
          },
        }),
      ),
    );

    yield* play.type(HtmlLocator.label("Your name"), "Ada");
    yield* play.click(HtmlLocator.role("button", { name: "Join" }));

    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Load earlier turns" })).toExist();
    yield* play.expect(Locator.text("Can you add tests too?")).toExist();
    yield* play.expect(Locator.text("Waiting for approval")).toExist();
    // A guest cannot act on the thread, so no control offers to.
    yield* play
      .expect(HtmlLocator.role("button", { name: "Fork from this response" }))
      .toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Edit from here" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Reply to this response" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it("times a notification-started turn from the notification and hides interrupt signals", () => {
  const notified = (ordinal: number, fields: Record<string, unknown>) => {
    const entry = item(ordinal, fields);
    return { ...entry, item: { ...entry.item, runId: "run-2" } };
  };
  const snapshot = projectThreadSnapshot({
    ...projection,
    runs: [
      { ...run("run-1", 1, "completed", "msg-user"), workStartedAt: at(0) },
      // A notification turn keeps its run's first workStartedAt, minutes before it began.
      { ...run("run-2", 2, "completed", "msg-user"), workStartedAt: at(0) },
      run("run-3", 3, "completed", "msg-user"),
    ],
    visibleTurnItems: [
      ...projection.visibleTurnItems,
      notified(40, {
        id: "note-1",
        type: "notification",
        source: { kind: "monitor" },
        outcome: "completed",
        summary: "#1: checks passed",
      }),
      notified(45, { id: "cmd-3", type: "command_execution", input: "gh pr checks", exitCode: 0 }),
      notified(51, {
        id: "answer-2",
        type: "assistant_message",
        messageId: "msg-answer-2",
        text: "Merged.",
        streaming: false,
      }),
      {
        ...item(52, { id: "stop-1", type: "run_interrupt_request", message: "Stopped by user" }),
        item: {
          ...item(52, { id: "stop-1", type: "run_interrupt_request", message: "Stopped by user" })
            .item,
          runId: "run-3",
        },
      },
    ],
  } as unknown as OrchestrationV2ThreadProjection);
  const tags = snapshot.rows.map((row) => row._tag);
  assert.include(tags, "Notification");
  assert.notInclude(
    snapshot.rows.flatMap((row) => (row._tag === "Notice" ? [row.message] : [])),
    "Stopped by user",
  );
  const folds = snapshot.rows.filter((row) => row._tag === "TurnFold");
  // As apps/web: each turn runs from its prompt or notification to its answer.
  assert.deepStrictEqual(
    folds.map((row) => row.durationMs),
    [3000, 11000],
  );
});

it.effect(
  "cites a response's selection in the composer, comments on it and sends the quote",
  () => {
    const sent: Array<SendPromptInput> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedThreadView, {
        threadId,
        environmentId: memoryEnvironmentId,
        projectTitle: "codething-mvp",
        cwd: "",
        modelOptions: [],
        diffPanelOpen: false,
        terminalOpen: false,
        theme: "dark",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ThreadApiFixtures.makeMemory({
              snapshots: { [threadId]: projectThreadSnapshot(projection) },
            }),
            ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
          ),
        ),
      );
      yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();

      const citation: AssistantCitation = {
        version: 1,
        environmentId: memoryEnvironmentId,
        threadId,
        messageId: MessageId.make("msg-answer"),
        text: "clamp",
        start: 6,
        end: 11,
        prefix: "Added ",
        suffix: " to src/math.ts.",
      };
      // TestHost has no DOM selection: the watcher reports one, and the reader presses Cite.
      yield* play.mounted(
        WatchCiteSelection,
        CiteSelectionReport.Selected({ citation, x: 120, y: 80 }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
      // The prompt editor draws the quote's chip and marks it for the comment editor to anchor to.
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      const comment = HtmlLocator.label("Comment on selected text");
      yield* play.type(comment, "Why here?");
      yield* play.keydown(comment, "Enter", { meta: true });

      yield* play.expect(HtmlLocator.label("Prompt")).toExist();
      assert.strictEqual(
        sent[0]?.text,
        serializeAssistantCitation({ ...citation, comment: "Why here?" }),
      );
    }).pipe(Effect.provide(testLayer));
  },
);

const promptItem = (ordinal: number, id: string, text: string) =>
  item(ordinal, {
    id,
    type: "user_message",
    messageId: `msg-${id}`,
    inputIntent: "turn_start",
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  });

const historyPage = (
  visibleTurnItems: ReadonlyArray<ReturnType<typeof item>>,
  hasEarlier: boolean,
) =>
  projectThreadSnapshot(
    {
      ...projection,
      runs: [projection.runs[0]!],
      visibleTurnItems,
    } as unknown as OrchestrationV2ThreadProjection,
    { hasEarlier, loadingEarlier: false, earlierError: null },
  );

/** The memory ThreadApi, where each `loadEarlier` reveals the next of `pages`. */
const pagedThreadApi = (
  calls: Ref.Ref<ReadonlyArray<ThreadApi.ThreadApiCall>>,
  [first, ...earlier]: readonly [ThreadSnapshot, ...ReadonlyArray<ThreadSnapshot>],
) =>
  Layer.effect(
    ThreadApi.ThreadApi,
    Effect.gen(function* () {
      const memory = yield* ThreadApi.ThreadApi;
      const current = yield* SubscriptionRef.make(first);
      const remaining = [...earlier];
      return {
        ...memory,
        snapshots: () => SubscriptionRef.changes(current),
        loadEarlier: (id, range) =>
          memory.loadEarlier(id, range).pipe(
            Effect.andThen(() => {
              const next = remaining.shift();
              return next === undefined ? Effect.void : SubscriptionRef.set(current, next);
            }),
          ),
      } satisfies ThreadApi.ThreadApi["Service"];
    }),
  ).pipe(Layer.provide(ThreadApiFixtures.makeMemory({ calls })));

const recallDraft = <E>(
  play: {
    readonly expect: (locator: Locator.Locator) => {
      readonly toExist: () => Effect.Effect<void, E>;
    };
  },
  text: string,
) =>
  Effect.gen(function* () {
    yield* play.expect(HtmlLocator.label("Prompt")).toExist();
    const api = yield* ComposerApi.ComposerApi;
    const draft = yield* api.loadDraft(threadKey({ environmentId: memoryEnvironmentId, threadId }));
    assert.strictEqual(Option.match(draft, { onNone: () => "", onSome: (d) => d.text }), text);
  });

const recallProps = {
  threadId,
  environmentId: memoryEnvironmentId,
  projectTitle: "codething-mvp",
  cwd: "",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark",
} as const;

it.effect("ArrowUp past the loaded page loads older history and recalls its prompt (#47465)", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const newest = promptItem(5, "user-ship", "Ship it");
    const play = yield* HtmlPlay.make(HostedThreadView, recallProps).pipe(
      Effect.provide(
        pagedThreadApi(calls, [
          historyPage([newest], true),
          historyPage([promptItem(0, "user-1", "Add a clamp helper"), newest], false),
        ]),
      ),
    );
    const prompt = HtmlLocator.label("Prompt");

    yield* play.keydown(prompt, "ArrowUp");
    yield* recallDraft(play, "Ship it");
    yield* play.keydown(prompt, "ArrowUp");
    yield* recallDraft(play, "Add a clamp helper");
    yield* play.keydown(prompt, "ArrowDown");
    yield* recallDraft(play, "Ship it");

    assert.deepStrictEqual(yield* Ref.get(calls), [{ _tag: "loadEarlier", threadId }]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("prompt recall stops at the start of the thread once no older history remains", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const newest = promptItem(5, "user-ship", "Ship it");
    const play = yield* HtmlPlay.make(HostedThreadView, recallProps).pipe(
      Effect.provide(
        pagedThreadApi(calls, [
          historyPage([newest], true),
          historyPage(
            [
              item(3, {
                id: "answer-1",
                type: "assistant_message",
                messageId: "msg-answer",
                text: "Added clamp to src/math.ts.",
                streaming: false,
              }),
              newest,
            ],
            false,
          ),
        ]),
      ),
    );
    const prompt = HtmlLocator.label("Prompt");

    yield* play.keydown(prompt, "ArrowUp");
    yield* play.keydown(prompt, "ArrowUp");
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* recallDraft(play, "Ship it");
    yield* play.keydown(prompt, "ArrowUp");
    yield* recallDraft(play, "Ship it");
    yield* play.keydown(prompt, "ArrowDown");
    yield* recallDraft(play, "");

    assert.deepStrictEqual(yield* Ref.get(calls), [{ _tag: "loadEarlier", threadId }]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps a cited plan the reader collapsed collapsed when its row remounts", () =>
  Effect.gen(function* () {
    const plan = ThreadRow.ProposedPlan({
      id: "plan-1",
      foldId: null,
      markdown: ["# Plan", ...Array.from({ length: 30 }, (_, index) => `- step ${index + 1}`)].join(
        "\n",
      ),
      streaming: false,
      status: "proposed",
    });
    const props = (rows: ReadonlyArray<ThreadRow>) => ({
      rows,
      threadId,
      theme: "dark" as const,
      busy: false,
      findQuery: "",
      readOnly: false,
      guestShareId: null,
      hasEarlier: false,
      loadingEarlier: false,
      earlierError: null,
      scrollRequest: { rowId: null, nonce: 0 },
      citation: { rowId: plan.id, nonce: 1 },
    });
    const play = yield* HtmlPlay.make(HostedTimeline, props([plan]));
    const collapse = HtmlLocator.role("button", { name: "Collapse plan" });
    const expand = HtmlLocator.role("button", { name: "Expand plan" });

    // The citation opens the plan, and the reader closes it again.
    yield* play.click(collapse);
    yield* play.expect(expand).toExist();

    play.root.setProps(props([]));
    yield* play.expect(expand).toBeAbsent();
    play.root.setProps(props([plan]));
    yield* play.expect(expand).toExist();
    yield* play.expect(collapse).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);
