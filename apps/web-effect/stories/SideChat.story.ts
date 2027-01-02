import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert } from "@effect/vitest";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as Deferred from "effect/Deferred";
import type { CommandsOptions } from "../testkit/server/Commands.ts";

import { AppNoDeps } from "../src/components/App.ts";
import { DrawChatMarkdown } from "../src/lib/wordsMarkdown.ts";
import { AppRoute, threadRoute } from "../src/routes.ts";
import { thread } from "../testkit/FakeServer.ts";
import { storedLocally, writeFromAnotherTab } from "../testkit/FakeBrowser.ts";
import { HtmlRenderEvent, MountHtmlRender } from "../src/components/thread/frames.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import type { PromptEditorEvent } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { nextEditReport } from "../testkit/ComposerHost.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { desktopCaptures } from "../testkit/FakeSnapShots.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Option from "effect/Option";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { savedRightPanels } from "../testkit/fixtures/RightPanel.ts";
import {
  makePlayApp,
  type PlayAppOptions,
  PlayServers,
  PRIMARY_ENVIRONMENT_ID,
} from "../testkit/PlayApp.ts";

const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
const { thread: _thread, ...finishedTurn } = Turns.projection;
const sideChatTab = HtmlLocator.role("tab", { name: /Side chat/ });

const edited = (value: string): PromptEditorEvent => ({
  _tag: "Edited",
  seq: nextEditReport(),
  value,
  cursor: value.length,
  textChanged: true,
});

/** thread-1 after a finished turn, and thread-2 with nothing sent yet. */
const sideChatApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: {
        threads: [
          thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" }),
          thread({ id: "thread-2", projectId: "proj-1", title: "Empty thread" }),
        ],
      },
      threads: {
        timelines: {
          "thread-1": {
            projection: {
              ...finishedTurn,
              runs: finishedTurn.runs.filter((run) => run.status === "completed"),
            },
          },
        },
      },
    },
  }),
  TestGlobalEvents.layer,
);

it.effect("a side chat starts once the thread has a message, and closes", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.click(HtmlLocator.role("button", { name: /^Side chat/ }));
    yield* play.expect(sideChatTab).toExist();
    yield* play.click(HtmlLocator.role("button", { name: /^Close( side chat)?$/ }));
    yield* play.expect(sideChatTab).toBeAbsent();

    // On a thread with nothing sent, the side chat waits for the first message.
    yield* (yield* Router.Router).push(
      threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
    );
    yield* play.press("b", { ...mod(), alt: true });
    yield* play
      .expect(HtmlLocator.role("button", { name: /^Side chat/ }))
      .toHaveAttribute("aria-disabled", "true");
  }).pipe(Effect.provide(sideChatApp)),
);

const notes = {
  version: 1 as const,
  kind: "file" as const,
  contextId: "file_notes",
  label: "notes.pdf",
  attachmentId: "notes",
  name: "notes.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1_300_000,
};
const notesAttachment = {
  type: "file" as const,
  id: notes.attachmentId,
  name: notes.name,
  mimeType: notes.mimeType,
  sizeBytes: notes.sizeBytes,
};
const SIDE = "side-1";

/** thread-1's side chat: the user sent a PDF, and the agent answered. */
const sideChatTurn = {
  runs: [Timeline.run(SIDE, "run-1", 1, "completed", "msg-file")],
  messages: [
    { ...Timeline.userMessage(SIDE, "msg-file", "run-1", "notes"), attachments: [notesAttachment] },
  ],
  visibleTurnItems: [
    Timeline.item(SIDE, 0, {
      id: "user-file",
      type: "user_message",
      messageId: "msg-file",
      inputIntent: "turn_start",
      text: formatComposerContextReference({
        ...notes,
        contextId: ComposerContextId.make(notes.contextId),
      }),
      attachments: [notesAttachment],
      context: { version: 1, records: [notes] },
      createdBy: "user",
      creationSource: "web",
    }),
    Timeline.item(SIDE, 1, {
      id: "answer-1",
      type: "assistant_message",
      messageId: "msg-answer",
      text: "The notes cover the clamp helper.",
      streaming: false,
    }),
  ],
};

/** thread-1 with its side chat open in the panel, as a reload restores the panel's tabs. */
const openSideChat = (
  sideTurn: typeof sideChatTurn = sideChatTurn,
  desktop?: PlayAppOptions["desktop"],
  commands?: CommandsOptions,
) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/local/thread-1",
      ...(desktop === undefined ? {} : { desktop }),
      storage: {
        local: savedRightPanels({
          "local:thread-1": {
            surfaces: [{ id: `thread:${SIDE}`, kind: "thread", threadId: SIDE }],
            activeSurfaceId: `thread:${SIDE}`,
          },
        }),
      },
      primary: {
        ...(commands === undefined ? {} : { commands }),
        shell: {
          threads: [
            thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" }),
            thread({
              id: SIDE,
              projectId: "proj-1",
              title: "Side chat",
              lineage: {
                rootThreadId: "thread-1",
                parentThreadId: "thread-1",
                relationshipToParent: "fork",
                sideChat: true,
              },
            }),
          ],
        },
        threads: {
          timelines: {
            "thread-1": { projection: finishedTurn },
            [SIDE]: { projection: sideTurn },
          },
        },
      },
    }),
    TestGlobalEvents.layer,
  );
const openSideChatApp = openSideChat();

it.effect(
  "in a side chat, a sent file opens in the right panel, and a response forks into a regular thread (#59996)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.click(HtmlLocator.role("button", { name: "Preview notes.pdf" }));
      yield* play.expect(HtmlLocator.role("tab", { name: /notes\.pdf/ })).toExist();

      yield* play.click(HtmlLocator.role("tab", { name: /Side chat/ }));
      yield* play.click(
        Locator.inside(
          Locator.attr("data-side-chat-pane"),
          HtmlLocator.role("button", { name: "Fork from this response" }),
        ),
      );
      // A regular thread, listed in the sidebar as side chats never are, and opened.
      yield* play.expect(HtmlLocator.role("button", { name: /^Side chat fork/ })).toExist();
      assert.notInclude(router.location().url, "thread-1");
    }).pipe(Effect.provide(openSideChatApp)),
);

it.effect(
  "closing a side chat that never ran keeps it reopenable while it holds a draft, as apps/web (#70038)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const sidePrompt = Locator.inside(
        Locator.attr("data-side-chat-pane"),
        Locator.attr("data-composer-prompt", "true"),
      );
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.expect(sidePrompt).toExist();
      yield* play.mounted(sidePrompt, MountPromptEditor, edited("Check the clamp bounds"));
      // The composer saves its draft once typing pauses.
      yield* TestClock.adjust("300 millis");
      yield* play.click(HtmlLocator.role("button", { name: /^Close( side chat)?$/ }));
      yield* play.expect(sideChatTab).toBeAbsent();
      // The server cannot see the draft, so the side chat stays, and Reopen Closed Tab offers it.
      assert.isDefined(server.shell.thread(SIDE));
      const { local = {} } = yield* storedLocally;
      assert.include(local["t3code:closed-views:v2"] ?? "", `"threadId":"${SIDE}"`);
    }).pipe(Effect.provide(openSideChat({ runs: [], messages: [], visibleTurnItems: [] }))),
);

const sidePrompt = Locator.inside(
  Locator.attr("data-side-chat-pane"),
  Locator.attr("data-composer-prompt", "true"),
);
const closeSideChat = HtmlLocator.role("button", { name: /^Close( side chat)?$/ });
const savedSideDrafts = (drafts: Readonly<Record<string, unknown>>) =>
  JSON.stringify({
    state: {
      draftsByThreadKey: drafts,
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    },
    version: 9,
  });

it.effect(
  "closing a side chat keeps it while another tab holds its draft, as apps/web (#70294)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.expect(sidePrompt).toExist();
      yield* play.mounted(sidePrompt, MountPromptEditor, edited("Mine"));
      yield* TestClock.adjust("300 millis");
      yield* writeFromAnotherTab(
        "t3code:composer-drafts:v1",
        savedSideDrafts({
          [`${PRIMARY_ENVIRONMENT_ID}:${SIDE}`]: { prompt: "From the other tab", attachments: [] },
        }),
      );
      // This tab clears its own and closes before the composer's next save.
      yield* play.mounted(sidePrompt, MountPromptEditor, edited(""));
      yield* play.click(closeSideChat);
      yield* play.expect(sideChatTab).toBeAbsent();
      assert.isDefined(server.shell.thread(SIDE));
    }).pipe(Effect.provide(openSideChat({ runs: [], messages: [], visibleTurnItems: [] }))),
);

it.effect(
  "closing a side chat right after clearing its draft here discards it, as apps/web (#70294)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.expect(sidePrompt).toExist();
      yield* play.mounted(sidePrompt, MountPromptEditor, edited("Check the clamp bounds"));
      yield* TestClock.adjust("300 millis");
      // Cleared, and closed before the composer's next save.
      yield* play.mounted(sidePrompt, MountPromptEditor, edited(""));
      yield* play.click(closeSideChat);
      yield* play.expect(sideChatTab).toBeAbsent();
      yield* TestClock.adjust("300 millis");
      assert.isUndefined(server.shell.thread(SIDE));
    }).pipe(Effect.provide(openSideChat({ runs: [], messages: [], visibleTurnItems: [] }))),
);

it.effect("an unlisted side chat whose load failed says so instead of a blank pane", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("b", { ...mod(), alt: true });
    yield* play.expect(Locator.text("Could not load this thread", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          storage: {
            // An older side chat the machine's list no longer names.
            local: savedRightPanels({
              "local:thread-1": {
                surfaces: [{ id: "thread:older-1", kind: "thread", threadId: "older-1" }],
                activeSurfaceId: "thread:older-1",
              },
            }),
          },
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Timeline thread" })],
            },
            threads: { unreadable: ["older-1"] },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect("a side chat's file link opens in the file dialog over its parent thread", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.press("b", { ...mod(), alt: true });
    yield* play
      .expect(Locator.text("The notes cover the clamp helper.", { exact: false }))
      .toExist();
    yield* play.mounted(
      Locator.inside(
        Locator.attr("data-side-chat-pane"),
        Locator.and(
          Locator.className("t3-chat-markdown"),
          Locator.text("clamp helper", { exact: false }),
        ),
      ),
      DrawChatMarkdown,
      {
        _tag: "chip",
        target: {
          anchorId: "t3-chat-file-link-1",
          path: "/workspace/codething-mvp/src/clamp.ts",
          targetPath: "/workspace/codething-mvp/src/clamp.ts",
          line: null,
          column: null,
          isDirectory: false,
          relativePath: "src/clamp.ts",
          media: null,
        },
        gesture: "open",
        x: 0,
        y: 0,
      },
    );
    yield* play.expect(HtmlLocator.role("dialog")).toExist();
    // Open in panel hands the file to the parent's panel, next to the side chat's tab.
    yield* play.click(HtmlLocator.role("button", { name: "Open in panel" }));
    yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("tab", { name: /clamp\.ts/ })).toExist();
    yield* play.expect(sideChatTab).toExist();
  }).pipe(Effect.provide(openSideChatApp)),
);

it.effect("a side chat deleted on the machine says so, and its composer goes", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const sideComposer = Locator.inside(
      Locator.attr("data-side-chat-pane"),
      HtmlLocator.role("textbox"),
    );
    yield* play.press("b", { ...mod(), alt: true });
    yield* play
      .expect(Locator.text("The notes cover the clamp helper.", { exact: false }))
      .toExist();
    yield* play.expect(sideComposer).toExist();

    server.threads.removeThread(SIDE);
    yield* play.expect(Locator.text("This side chat was deleted.", { exact: false })).toExist();
    yield* play.expect(sideComposer).toBeAbsent();
    // Focus recovery keeps focus in the pane, so the rest of a sentence stays out of the main chat.
    yield* play.expect(Locator.attr("data-side-chat-pane")).toHaveAttribute("tabindex", "-1");
  }).pipe(Effect.provide(openSideChatApp)),
);

/** The side chat's agent also published a page. */
const sideChatWithPage = {
  ...sideChatTurn,
  visibleTurnItems: [
    ...sideChatTurn.visibleTurnItems,
    Timeline.item(SIDE, 2, {
      id: "page-1",
      type: "dynamic_tool",
      toolName: "mcp__t3-code__html_render",
      input: {},
      output: { htmlRender: { attachmentId: "report", title: "Report", height: 240 } },
    }),
  ],
};

it.effect(
  "text selected in a side chat's published page is cited in that side chat, as apps/web (#64466)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      yield* play
        .expect(Locator.text("The notes cover the clamp helper.", { exact: false }))
        .toExist();
      yield* play.mounted(
        MountHtmlRender,
        HtmlRenderEvent.ChangedSelection({
          selection: { text: "Quarterly revenue", left: 10, top: 20, bottom: 40 },
        }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Cite selection in composer" }));
      yield* play.expect(HtmlLocator.role("toolbar", { name: "Selection actions" })).toBeAbsent();
      // The side chat has no side chats of its own.
      yield* play.expect(HtmlLocator.role("button", { name: "Ask in side chat" })).toBeAbsent();
      const draft = yield* (yield* ComposerApi.ComposerApi).loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(SIDE) }),
      );
      assert.strictEqual(
        Option.getOrNull(draft)?.text,
        `${serializeAssistantCitation(
          htmlRenderCitation(
            { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(SIDE) },
            "page-1",
            "Quarterly revenue",
          ),
        )} `,
      );
    }).pipe(Effect.provide(openSideChat(sideChatWithPage))),
);

it.effect(
  "a desktop capture lands in the side chat whose pane has focus, else in the main chat, as apps/web (#70533)",
  () => {
    const captures = desktopCaptures();
    return Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({
        snapShotEnabled: true,
        snapShotAnimations: false,
        snapShotPlaySound: false,
      });
      const api = yield* ComposerApi.ComposerApi;
      const attached = (threadId: string) =>
        Effect.map(
          api.loadDraft(
            threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(threadId) }),
          ),
          (draft) =>
            Option.getOrNull(draft)?.attachments.map((attachment) => attachment.name) ?? [],
        );
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(Locator.text("The notes cover the clamp helper.", { exact: false }))
        .toExist();
      captures.capture("c0ffee10");
      yield* play.expect(HtmlLocator.role("button", { name: "Preview shot.png" })).toExist();
      assert.deepStrictEqual(yield* attached("thread-1"), ["shot.png"]);

      yield* play.fire(Locator.attr("data-side-chat-pane", SIDE), "focusin");
      captures.capture("c0ffee11");
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* attached(SIDE), ["shot.png"]);
      assert.deepStrictEqual(yield* attached("thread-1"), ["shot.png"]);
    }).pipe(Effect.provide(openSideChat(sideChatTurn, captures.desktop)));
  },
);

it.effect(
  "closing a side chat while typing keeps its draft and the side chat, as apps/web (#70038)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.expect(sidePrompt).toExist();
      // Closed before typing pauses.
      yield* play.mounted(sidePrompt, MountPromptEditor, edited("Check the clamp bounds"));
      yield* play.click(closeSideChat);
      yield* play.expect(sideChatTab).toBeAbsent();
      assert.isDefined(server.shell.thread(SIDE));
      const { local = {} } = yield* storedLocally;
      assert.include(local["t3code:composer-drafts:v1"] ?? "", "Check the clamp bounds");
    }).pipe(Effect.provide(openSideChat({ runs: [], messages: [], visibleTurnItems: [] }))),
);

const messageArrives = Deferred.makeUnsafe<void>();

it.effect(
  "closing a side chat while its first message is on its way keeps the side chat, as apps/web (#70038)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.expect(sidePrompt).toExist();
      yield* play.mounted(sidePrompt, MountPromptEditor, edited("Check the clamp bounds"));
      yield* play.keydown(sidePrompt, "Enter", { code: "Enter" });
      yield* play.mounted(sidePrompt, MountPromptEditor, {
        _tag: "SubmitRequested",
        seq: 1,
        value: "Check the clamp bounds",
        cursor: 22,
      });
      assert.lengthOf(server.commands.messages(), 1);
      yield* play.click(closeSideChat);
      yield* play.expect(sideChatTab).toBeAbsent();
      yield* Deferred.succeed(messageArrives, undefined);
      yield* TestClock.adjust("300 millis");
      assert.isDefined(server.shell.thread(SIDE));
      assert.deepStrictEqual(
        server.commands.messages().map((message) => message.text),
        ["Check the clamp bounds"],
      );
      // The sent message is not left behind as a draft.
      const { local = {} } = yield* storedLocally;
      assert.notInclude(local["t3code:composer-drafts:v1"] ?? "", "Check the clamp bounds");
    }).pipe(
      Effect.provide(
        openSideChat({ runs: [], messages: [], visibleTurnItems: [] }, undefined, {
          decide: (command) =>
            command.type === "message.dispatch" ? Deferred.await(messageArrives) : Effect.void,
        }),
      ),
    ),
);

it.effect(
  "keys pressed as Settings opens over a thread stay out of its side chat's draft, as apps/web (#69879)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const inertPrompt = Locator.inside(
        Locator.attr("data-side-chat-pane"),
        Locator.inside(Locator.attr("inert"), Locator.attr("data-composer-prompt", "true")),
      );
      yield* play.press("b", { ...mod(), alt: true });
      yield* play.expect(sidePrompt).toExist();
      yield* play.expect(inertPrompt).toBeAbsent();
      yield* (yield* Router.Router).push(
        AppRoute.SettingsSection({ params: { section: "general" } }),
      );
      yield* play.expect(inertPrompt).toExist();
    }).pipe(Effect.provide(openSideChatApp)),
);
