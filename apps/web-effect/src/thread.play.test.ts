import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  GitRefName,
  TurnItemId,
  GuestStreamEvent,
  CheckpointId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  RunId,
  ThreadId,
  type AssistantCitation,
} from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { threadKey } from "@t3tools/client-runtime/state/entities";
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
import { ThreadTimeline, ThreadTimelineProps } from "./components/thread/ThreadTimeline.ts";
import { projectThreadSnapshot, ThreadRow, type ThreadSnapshot } from "./domain/thread/timeline.ts";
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
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";
import * as Projection from "./services/ThreadProjection.test-fixtures.ts";
import * as Timeline from "./domain/thread/timeline.test-fixtures.ts";
import { TrackChatCanvas } from "./components/thread/mounts.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";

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
      view: () =>
        Toast.Provider(h, {
          children: [
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () => ThreadView(h, { props: h.props }),
            }),
          ],
        }),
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
      view: () =>
        Toast.Provider(h, {
          children: [
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () => ThreadTimeline(h, { props: h.props, slots: { footer: null } }),
            }),
          ],
        }),
    }),
});

// App renders every page, the guest's included, under its language and toast owners.
const HostedGuestView = Html.component({
  name: "HostedGuestView",
  props: GuestView.props,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () => GuestView(h, { props: h.props }),
            }),
          ],
        }),
    }),
});

const testLayer = LayersFixtures.makeTestWith(
  { url: "/" },
  Layer.mergeAll(Confirmations.layer, ImageLightbox.layer),
);
/** `testLayer`, with `override` in place of one of its memory services, such as ThreadApi. */
const threadTestLayer = <A, E, R>(override: Layer.Layer<A, E, R>) =>
  LayersFixtures.makeTestWith(
    { url: "/" },
    Layer.mergeAll(Confirmations.layer, ImageLightbox.layer, override),
  );

const decodeGuestEvent = Schema.decodeSync(GuestStreamEvent);
const { threadId, item, projection } = Timeline;

it.effect("folds a finished turn, forks a response, rewinds, and removes a queued message", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    // The server deferred the turn's work behind its first command; opening the fold loads it.
    // Files revert only in an isolated worktree, as apps/web's RevertConfirmHost.
    const deferred = {
      ...projection,
      thread: { ...projection.thread, worktreePath: "/repo/.t3/worktrees/clamp" },
      visibleTurnItems: projection.visibleTurnItems.map((row) =>
        row.sourceItemId === "cmd-1"
          ? {
              ...row,
              item: { ...row.item, deferredWork: { cursor: "c", itemCount: 9, lastOrdinal: 2 } },
            }
          : row,
      ),
    };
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
    yield* play.click(HtmlLocator.role("button", { name: "Revert files too" }));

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

it.effect("Mod+Shift+Enter does not send the queued message being edited (#49140)", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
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
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
          calls,
        }),
      ),
    );
    const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
    const sendFirst = play.press("Enter", {
      shift: true,
      ...(mac ? { meta: true } : { ctrl: true }),
    });
    const started = Ref.get(calls).pipe(
      Effect.map((all) => all.filter((call) => call._tag === "startQueuedRun").length),
    );

    yield* play.click(HtmlLocator.role("button", { name: "Edit queued message" }));
    yield* play.expect(Locator.text("Editing in the composer")).toExist();
    yield* sendFirst;
    assert.strictEqual(yield* started, 0);

    yield* play.click(
      Locator.inside(
        HtmlLocator.role("region", { name: "1 queued message" }),
        HtmlLocator.role("button", { name: "Cancel editing queued message" }),
      ),
    );
    yield* sendFirst;
    assert.strictEqual(yield* started, 1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("the owner sends a guest's waiting message and stops sharing", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<ThreadApi.ThreadApiCall>>([]);
    const guestMessageId = GuestMessageId.make("guest-msg-1");
    const shared = {
      ...projection,
      thread: Projection.appThread(threadId, {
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
      }),
    };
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
    });
    // Test hosts run no mounts; the canvas reports that the inline card fits, as in a browser.
    yield* play.mounted(TrackChatCanvas, { fits: true, tall: true, fitsSettled: false });

    yield* play.expect(HtmlLocator.role("button", { name: "Branch: t3/feature" })).toExist();
    yield* play.expect(Locator.text("Detached HEAD")).toBeAbsent();
  }).pipe(
    Effect.provide(
      threadTestLayer(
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
    ),
  ),
);

it.effect("cancelling a title rename returns focus to the thread title", () => {
  return Effect.gen(function* () {
    const host = yield* TestHtmlHost.TestHtmlHost;
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "/repo",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    });
    const title = HtmlLocator.role("heading", { name: "Timeline thread" });
    yield* play.fire(title, "dblclick", {});
    // The field takes focus as it opens; Escape hands it back to the title.
    assert.strictEqual(host.activeElement()?.attrs["aria-label"], "Thread title");
    yield* play.keydown(HtmlLocator.label("Thread title"), "Escape");
    yield* play.expect(HtmlLocator.label("Thread title")).toBeAbsent();
    assert.strictEqual(
      host.activeElement()?.attrs["aria-label"],
      "Thread actions for Timeline thread",
    );
  }).pipe(
    Effect.provide(
      threadTestLayer(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
        }),
      ),
    ),
  );
});

it.effect("committing a title rename with Enter returns focus to the thread title", () => {
  return Effect.gen(function* () {
    const host = yield* TestHtmlHost.TestHtmlHost;
    const play = yield* HtmlPlay.make(HostedThreadView, {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "/repo",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    });
    yield* play.fire(HtmlLocator.role("heading", { name: "Timeline thread" }), "dblclick", {});
    yield* play.type(HtmlLocator.label("Thread title"), " renamed");
    yield* play.keydown(HtmlLocator.label("Thread title"), "Enter");
    yield* play.expect(HtmlLocator.label("Thread title")).toBeAbsent();
    assert.match(host.activeElement()?.attrs["aria-label"] ?? "", /^Thread actions for /);
  }).pipe(
    Effect.provide(
      threadTestLayer(
        ThreadApiFixtures.makeMemory({
          snapshots: { [threadId]: projectThreadSnapshot(projection) },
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
    });
    // Test hosts run no mounts; the canvas reports that the inline card fits, as in a browser.
    yield* play.mounted(TrackChatCanvas, { fits: true, tall: true, fitsSettled: false });
    const branch = HtmlLocator.role("button", { name: "Branch: t3/feature" });
    const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

    yield* play.fire(branch, "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitemcheckbox", { name: "Branch and pull request" }));
    yield* play.expect(branch).toBeAbsent();

    yield* play.fire(HtmlLocator.role("button", { name: /^Open in/ }), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Reset to default" }));
    yield* play.expect(branch).toExist();
  }).pipe(
    Effect.provide(
      threadTestLayer(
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
    ),
  ),
);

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
      },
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
    const snapshot = projectThreadSnapshot(projection, {
      hasEarlier: true,
      loadingEarlier: false,
      earlierError: null,
      gaps: [{ seamItemId: "user-1", ordinal: 0 }],
    });
    const props = {
      threadId,
      environmentId: memoryEnvironmentId,
      projectTitle: "codething-mvp",
      cwd: "",
      modelOptions: [],
      diffPanelOpen: false,
      terminalOpen: false,
      theme: "dark",
    } as const;
    const play = yield* HtmlPlay.make(HostedThreadView, props).pipe(
      Effect.provide(
        Layer.mergeAll(
          // As apps/web, only a server that searches threads offers find.
          ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig({ threadFind: true })),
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
      ),
    );

    yield* play.click(HtmlLocator.role("button", { name: "Load skipped items" }));
    play.root.setProps({ ...props, request: { seq: 1, ask: ThreadAsk.Find() } });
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
    const play = yield* HtmlPlay.make(HostedGuestView, {
      entry: { shareId: GuestShareId.make("share-1"), credential: "share-1.signature" },
    });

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
  }).pipe(
    Effect.provide(
      threadTestLayer(
        OnboardingApiFixtures.makeMemory({
          ...OnboardingApiFixtures.defaultOnboardingMemoryState,
          guest: {
            credential: "share-1.signature",
            events: [
              decodeGuestEvent({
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
              }),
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
            ],
          },
        }),
      ),
    ),
  ),
);

const answerCitation: AssistantCitation = {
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
const placement = {
  bounds: { left: 0, top: 0, right: 800, bottom: 600 },
  selectionTop: 120,
  selectionBottom: 140,
  anchorLeft: 40,
};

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
      });
      yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();

      const citation = answerCitation;
      // TestHost has no DOM selection: the watcher reports one, and the reader presses Cite.
      yield* play.mounted(
        WatchCiteSelection,
        CiteSelectionReport.Selected({ citation, placement }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
      // The prompt editor draws the quote's chip and marks it for the comment editor to anchor to.
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      const comment = HtmlLocator.label("Comment on selected text");
      yield* play.type(comment, "Why here?");
      // Alt+Enter and Mod+Alt+Enter insert a line instead of submitting.
      yield* play.keydown(comment, "Enter", { alt: true });
      yield* play.expectIgnored();
      yield* play.keydown(comment, "Enter", { meta: true, alt: true });
      yield* play.expectIgnored();
      assert.strictEqual(sent.length, 0);
      yield* play.keydown(comment, "Enter", { meta: true });

      yield* play.expect(HtmlLocator.label("Message Timeline thread")).toExist();
      assert.strictEqual(
        sent[0]?.text,
        serializeAssistantCitation({ ...citation, comment: "Why here?" }),
      );
    }).pipe(
      Effect.provide(
        threadTestLayer(
          Layer.mergeAll(
            ThreadApiFixtures.makeMemory({
              snapshots: { [threadId]: projectThreadSnapshot(projection) },
            }),
            ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "the citation comment editor's Send button saves the comment and sends, as apps/web (#51933)",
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
      });
      yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
      yield* play.mounted(
        WatchCiteSelection,
        CiteSelectionReport.Selected({ citation: answerCitation, placement }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      yield* play.type(HtmlLocator.label("Comment on selected text"), "Why here?");
      yield* play.click(HtmlLocator.role("button", { name: "Send" }));
      yield* play.expect(HtmlLocator.label("Message Timeline thread")).toExist();
      assert.strictEqual(
        sent[0]?.text,
        serializeAssistantCitation({ ...answerCitation, comment: "Why here?" }),
      );
    }).pipe(
      Effect.provide(
        threadTestLayer(
          Layer.mergeAll(
            ThreadApiFixtures.makeMemory({
              snapshots: { [threadId]: projectThreadSnapshot(projection) },
            }),
            ComposerApiFixtures.makeMemory({ onSend: (input) => sent.push(input) }),
          ),
        ),
      ),
    );
  },
);

it.effect("a response's selection starts a side chat with the quote left in its draft", () => {
  const forked: Array<string> = [];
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
    });
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.mounted(
      WatchCiteSelection,
      CiteSelectionReport.Selected({ citation: answerCitation, placement }),
    );
    yield* play
      .expect(HtmlLocator.role("button", { name: "Cite selection in composer" }))
      .toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Ask in side chat" }));
    yield* play.expect(HtmlLocator.role("toolbar", { name: "Selection actions" })).toBeAbsent();
    assert.deepStrictEqual(forked, [threadId]);
    const draft = yield* (yield* ComposerApi.ComposerApi).loadDraft(
      threadKey({ environmentId: memoryEnvironmentId, threadId: ThreadId.make("thread-side-1") }),
    );
    assert.strictEqual(
      Option.getOrNull(draft)?.text,
      `${serializeAssistantCitation(answerCitation)} `,
    );
    // Nothing is sent: the question is the reader's to write.
    assert.strictEqual(sent.length, 0);
  }).pipe(
    Effect.provide(
      threadTestLayer(
        Layer.mergeAll(
          ServerConfigFixtures.makeMemory(
            ServerConfigFixtures.serverConfig({
              environment: { capabilities: { sideChats: true } },
            }),
          ),
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(projection) },
          }),
          ComposerApiFixtures.makeMemory({
            onForkSideChat: (id) => forked.push(id),
            onSend: (input) => sent.push(input),
          }),
        ),
      ),
    ),
  );
});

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
    },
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
    yield* play.expect(HtmlLocator.label("Message Timeline thread")).toExist();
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
    const prompt = HtmlLocator.label("Message Timeline thread");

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
    const prompt = HtmlLocator.label("Message Timeline thread");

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

it.effect(
  "the chat stays where the details card will put it while the right panel closes, as apps/web",
  () =>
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
      });
      const canvas = Locator.attr("data-chat-canvas");
      // Mid-transition the card does not fit yet, but will once the panel is shut.
      yield* play.mounted(TrackChatCanvas, { fits: false, tall: true, fitsSettled: true });
      yield* play.expect(canvas).toHaveAttribute("data-details-settling", "");
      yield* play.expect(canvas).toHaveAttribute("data-details-inline", false);
      yield* play.mounted(TrackChatCanvas, { fits: true, tall: true, fitsSettled: false });
      yield* play.expect(canvas).toHaveAttribute("data-details-inline", "");
      yield* play.expect(canvas).toHaveAttribute("data-details-settling", false);
    }).pipe(
      Effect.provide(
        threadTestLayer(
          ThreadApiFixtures.makeMemory({
            snapshots: { [threadId]: projectThreadSnapshot(projection) },
          }),
        ),
      ),
    ),
);
