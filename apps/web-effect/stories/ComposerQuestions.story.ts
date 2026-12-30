import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { NodeId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Html from "effect/ui/html/Html";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { currentPlatform } from "../src/lib/keybindings.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { THREAD_SNAPSHOT_IDLE_TTL_MS } from "@t3tools/client-runtime/state/thread-retention";
import { AppNoDeps } from "../src/components/App.ts";
import { DrawChatMarkdown } from "../src/lib/wordsMarkdown.ts";
import { Composer, ComposerEvents } from "../src/components/Composer.ts";
import { AppRoute, threadRoute } from "../src/routes.ts";
import type { PendingQuestion } from "../src/model.ts";
import { VoiceOwnerIndicator } from "../src/components/composer/VoiceOwnerIndicator.ts";
import {
  PendingQuestionDrafts,
  withQuestionDraft,
} from "../src/components/composer/questionDrafts.ts";
import {
  MountPromptEditor,
  type PromptEditorEvent,
} from "../src/components/composer/promptEditor/PromptEditor.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { terminalContextRecord } from "../src/components/terminal/terminalContext.ts";
import { THREAD_DRAG_TYPE } from "../src/components/sidebar/SidebarRows.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { Toast } from "../src/ui/index.ts";
import { Toaster, ToasterRelay } from "../src/ui/Toaster.ts";
import { Confirmations } from "../src/ui/Confirmations.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { I18n } from "../src/i18n/I18n.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { thread, WORKSPACE_FILES } from "../testkit/FakeServer.ts";
import { storedLocally } from "../testkit/FakeBrowser.ts";
import { APPS_WEB_DRAFT_IMAGE_PREFIX } from "../testkit/fixtures/AppsWebDrafts.ts";
import { COMPOSER_DRAFTS_KEY } from "../src/components/composer/composerDraftFile.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import { threadApp } from "../testkit/ThreadHost.ts";
import { refusal } from "../testkit/server/Commands.ts";

import {
  advertiseFileLimit,
  COPIED_SHOT,
  HostedComposer,
  LAPTOP,
  ONE_PIXEL_PNG,
  SCAN_LOG,
  answerQuote,
  chooseEnvironmentVoice,
  composerApp,
  draftComposerProps,
  edited,
  editorValue,
  laptopHolding,
  onThisComputer,
  option,
  playComposer,
  playComposerHearingAudio,
  pngFile,
  recordRawAudio,
  scanLog,
  speak,
  submitRequested,
  surface,
  threadComposerProps,
  withoutUploads,
} from "../testkit/ComposerHost.ts";

const answerQuestion: PendingQuestion = {
  requestId: RuntimeRequestId.make("req-voice"),
  dismissible: false,
  canRespond: true,
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [{ label: "SQLite", description: "Local", value: "SQLite" }],
      multiSelect: false,
      allowCustomAnswer: true,
    },
  ],
};

// A thread's composer asking `answerQuestion`, which unmounts when the thread is left.
const QuestionComposerPage = Html.component({
  name: "QuestionComposerPage",
  props: Schema.Struct({ shown: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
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
                view: () =>
                  h.div.children(
                    h.props.shown &&
                      Composer(h, {
                        key: "thread",
                        props: { ...threadComposerProps, pendingQuestion: answerQuestion },
                      }),
                    VoiceOwnerIndicator(h, { props: {} }),
                  ),
              }),
              ToasterRelay(h, {}),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, Toaster.layer]));

const askedQuestion: PendingQuestion = {
  requestId: RuntimeRequestId.make("req-ask"),
  dismissible: true,
  canRespond: true,
  questions: [
    {
      id: "db",
      header: "Database",
      question: "Which database?",
      options: [
        { label: "SQLite", description: "SQLite option", value: "SQLite" },
        { label: "Postgres", description: "Postgres option", value: "Postgres" },
      ],
      multiSelect: false,
      allowCustomAnswer: true,
    },
    {
      id: "tests",
      header: "Tests",
      question: "Which suites?",
      options: [
        { label: "unit", description: "unit option", value: "unit" },
        { label: "e2e", description: "e2e option", value: "e2e" },
      ],
      multiSelect: true,
      allowCustomAnswer: true,
    },
  ],
};
const askedProps = { ...threadComposerProps, pendingQuestion: askedQuestion };
const answeredQuestions = <Event extends { readonly _tag: string }>(play: {
  readonly root: { readonly emitted: ReadonlyArray<Event> };
}) =>
  play.root.emitted.filter(
    (event): event is Extract<Event, { readonly _tag: "AnsweredQuestion" }> =>
      event._tag === "AnsweredQuestion",
  );
const threadDraftText = Effect.gen(function* () {
  const api = yield* ComposerApi.ComposerApi;
  const draft = yield* api.loadDraft(
    threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
  );
  return Option.match(draft, { onNone: () => "", onSome: (saved) => saved.text });
});

const copiedShot = (id: string) => ({
  ...COPIED_SHOT,
  contextId: ComposerContextId.make(`image_${id}`),
  label: `${id}.png`,
  attachmentId: id,
  name: `${id}.png`,
});
const pastedIntoAnswer = (answer: string, id: string): PromptEditorEvent => ({
  _tag: "PastedContext",
  text: `Like ${formatComposerContextReference(copiedShot(id))}`,
  context: { version: 1, source: { environmentId: LAPTOP }, records: [copiedShot(id)] },
  selection: { start: answer.length, end: answer.length },
});
const answerFiles = (play: {
  readonly root: { readonly emitted: ReadonlyArray<ComposerEvents> };
}) =>
  answeredQuestions(play).flatMap((answered) =>
    Object.values(answered.attachments).flatMap((files) => files.map((file) => file.name)),
  );

it.effect(
  "a question's dictation finished after its thread was left cleans up against the answer and lands in it, as apps/web",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const api = yield* ComposerApi.ComposerApi;
      const registry = yield* AtomRegistry.AtomRegistry;
      const server = (yield* PlayServers).primary;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
      });
      yield* chooseEnvironmentVoice;
      yield* core.updateDevicePreferences({ voiceCleanupEnabled: true });
      yield* api.saveDraft(key, { text: "the thread's own prompt", attachments: [] });
      const drafts = PendingQuestionDrafts.family(key);
      registry.update(drafts, (stored) =>
        withQuestionDraft(stored, answerQuestion, {
          requestId: answerQuestion.requestId,
          index: 0,
          answers: { db: { customAnswer: "Use Postgres" } },
          collapsed: null,
          cursor: null,
        }),
      );
      const indicator = Locator.attr("data-voice-owner-indicator", "");
      const play = yield* HtmlPlay.make(QuestionComposerPage, { shown: true });
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Stop voice input" })).toExist();

      play.root.setProps({ shown: false });
      yield* speak;
      yield* play.click(
        Locator.inside(indicator, HtmlLocator.role("button", { name: "Stop voice input" })),
      );
      yield* play.expect(indicator).toBeAbsent();
      assert.deepStrictEqual(
        server.voice.cleanups.map((request) => request.draft.text),
        ["Use Postgres"],
      );
      assert.strictEqual(
        registry.get(drafts)[answerQuestion.requestId]?.draft?.answers["db"]?.customAnswer,
        "Use Postgres or SQLite",
      );
      assert.strictEqual(
        Option.getOrNull(yield* api.loadDraft(key))?.text,
        "the thread's own prompt",
      );
    }).pipe(
      Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("or SQLite") } })),
    ),
);

it.effect("a digit key picks the open question's option, unless typed into a field", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        requestId: RuntimeRequestId.make("req-1"),
        dismissible: false,
        canRespond: true,
        questions: [
          {
            id: "tests",
            header: "Tests",
            question: "Which suites?",
            options: [
              { label: "unit", description: "Fast", value: "unit" },
              { label: "e2e", description: "Slow", value: "e2e" },
            ],
            multiSelect: true,
            allowCustomAnswer: true,
          },
        ],
      },
    });
    const e2e = HtmlLocator.role("button", { name: /^e2e/ });
    yield* play.press("2", { editable: true });
    yield* play.expectIgnored();
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "false");
    yield* play.press("2");
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "true");
    yield* play.expect(HtmlLocator.role("button", { name: "Submit" })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("in the answer box, Option (Alt) and a digit picks the question's option", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        requestId: RuntimeRequestId.make("req-1"),
        dismissible: false,
        canRespond: true,
        questions: [
          {
            id: "tests",
            header: "Tests",
            question: "Which suites?",
            options: [
              { label: "unit", description: "Fast", value: "unit" },
              { label: "e2e", description: "Slow", value: "e2e" },
            ],
            multiSelect: true,
            allowCustomAnswer: true,
          },
        ],
      },
    });
    const prompt = Locator.attr("data-composer-prompt", "true");
    const e2e = HtmlLocator.role("button", { name: /^e2e/ });
    const badge = isMacPlatform(currentPlatform()) ? "⌥2" : "Alt+2";
    yield* play.expect(Locator.text("2", { exact: false })).toExist();
    yield* play.focus(prompt);
    yield* play.expect(Locator.text(badge, { exact: false })).toExist();
    yield* play.keydown(prompt, "2", { code: "Digit2" });
    yield* play.expectIgnored();
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "false");
    yield* play.keydown(prompt, "™", { code: "Digit2", alt: true });
    yield* play.expect(e2e).toHaveAttribute("aria-pressed", "true");
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "question option shortcuts ignore presses while the stash drawer is open, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Park this idea"));
      yield* play.press("s", { meta: true });
      play.root.setProps({
        ...threadComposerProps,
        pendingQuestion: {
          requestId: RuntimeRequestId.make("req-1"),
          dismissible: false,
          canRespond: true,
          questions: [
            {
              id: "tests",
              header: "Tests",
              question: "Which suites?",
              options: [
                { label: "unit", description: "Fast", value: "unit" },
                { label: "e2e", description: "Slow", value: "e2e" },
              ],
              multiSelect: true,
              allowCustomAnswer: true,
            },
          ],
        },
      });
      const prompt = Locator.attr("data-composer-prompt", "true");
      const e2e = HtmlLocator.role("button", { name: /^e2e/ });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The question waits out the typing pause.
      yield* TestClock.adjust("1500 millis");
      yield* play.expect(e2e).toHaveAttribute("aria-pressed", "false");
      yield* play.click(HtmlLocator.role("button", { name: "Stashed prompts: 1. Open stash." }));
      yield* play
        .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: Park this idea" }))
        .toExist();
      yield* play.press("2");
      yield* play.keydown(prompt, "™", { code: "Digit2", alt: true });
      yield* play.expectIgnored();
      yield* play.expect(e2e).toHaveAttribute("aria-pressed", "false");

      yield* play.press("Escape");
      yield* play
        .expect(HtmlLocator.role("button", { name: "Restore stashed prompt: Park this idea" }))
        .toBeAbsent();
      yield* play.press("2");
      yield* play.expect(e2e).toHaveAttribute("aria-pressed", "true");
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a question takes back the answers given before its composer was here", () =>
  Effect.gen(function* () {
    const first = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* first.mounted(MountPromptEditor, edited("MySQL"));
    yield* TestClock.adjust("1 second");
    // Another composer on the thread finds the typed answer where the first left it.
    const back = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* back.expect(Locator.text("Which database?", { exact: false })).toExist();
    assert.strictEqual(yield* editorValue, "MySQL");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a question is answered one card at a time and submitted together", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.click(option("SQLite"));
    // apps/web shows a single choice picked for a moment, then moves on.
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    yield* TestClock.adjust("200 millis");
    yield* play.expect(Locator.text("Which suites?", { exact: false })).toExist();
    yield* play.click(option("unit"));
    yield* play.click(option("e2e"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
    assert.deepStrictEqual(answeredQuestions(play), [
      ComposerEvents.AnsweredQuestion({
        requestId: askedQuestion.requestId,
        answers: { db: "SQLite", tests: ["unit", "e2e"] },
        attachments: {},
      }),
    ]);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an answer typed right after picking an option stays on the question, as apps/web (#65194)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.click(option("SQLite"));
      yield* play.mounted(MountPromptEditor, edited("s"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      assert.strictEqual(yield* editorValue, "s");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked from the focused options keeps focus on the next question's options, as apps/web [#34637]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.focus(option("SQLite"));
      yield* play.click(option("SQLite"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(option("unit")).toBeFocused();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a dropped thread and an @-picked one go in the answer as chips, and reach the agent as links, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      const chip = (id: string, title: string) =>
        formatComposerContextReference(
          threadContextRecord(
            { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
            title,
          ),
        );
      const link = (id: string, title: string) =>
        formatThreadLink(
          { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(id) },
          title,
        );
      yield* play.mounted(MountPromptEditor, edited("See"));
      yield* play.drop(surface, {
        data: {
          [THREAD_DRAG_TYPE]: threadKey({
            environmentId: PRIMARY_ENVIRONMENT_ID,
            threadId: ThreadId.make("thread-notes"),
          }),
        },
      });
      assert.strictEqual(yield* editorValue, `See ${chip("thread-notes", "Release notes")} `);
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(yield* threadDraftText, "");
      // The answer's `@` searches threads as the prompt's does, and the pick goes in the answer.
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue}and @rel`));
      yield* play.click(HtmlLocator.role("option", { name: /Relay fix/ }));
      assert.strictEqual(
        yield* editorValue,
        `See ${chip("thread-notes", "Release notes")} and ${chip("thread-relay", "Relay fix")} `,
      );
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answeredQuestions(play), [
        ComposerEvents.AnsweredQuestion({
          requestId: askedQuestion.requestId,
          answers: {
            db: `See ${link("thread-notes", "Release notes")} and ${link("thread-relay", "Relay fix")}`,
            tests: ["unit"],
          },
          attachments: {},
        }),
      ]);
    }).pipe(
      Effect.provide(
        playComposer({
          shell: {
            threads: [
              thread({ id: "thread-1", projectId: "proj-1" }),
              thread({ id: "thread-notes", projectId: "proj-1", title: "Release notes" }),
              thread({ id: "thread-relay", projectId: "proj-1", title: "Relay fix" }),
            ],
          },
        }),
      ),
    ),
);

it.effect(
  "a question's files upload apart from the draft and go with its answer once uploaded",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("MySQL"));
      yield* play.drop(surface, { files: [new File(["hi"], "schema.sql")] });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "MySQL"));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      // apps/web holds the answer until its files have uploaded.
      yield* play
        .expect(
          Locator.text("Wait for attachments to finish uploading, or remove failed uploads.", {
            exact: false,
          }),
        )
        .toExist();
      assert.lengthOf(answeredQuestions(play), 0);
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const [answered] = answeredQuestions(play);
      assert.deepStrictEqual(answered?.answers, {
        db: "MySQL",
        tests: ["unit"],
      });
      assert.deepStrictEqual(
        answered?.attachments["db"]?.map(({ id }) => id),
        [server.attachments.uploads[0]?.attachmentId],
      );
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect(
  "a question's file the server's new limit doesn't take stops uploading and holds the answer, and uploads once it fits, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("MySQL"));
      yield* play.drop(surface, { files: [new File(["some notes"], "schema.sql")] });
      yield* TestClock.adjust("1 second");
      assert.lengthOf(server.attachments.uploads, 1);

      yield* advertiseFileLimit(4);
      yield* TestClock.adjust("1 second");
      yield* play
        .expect(HtmlLocator.role("button", { name: "Retry upload for schema.sql" }))
        .toBeAbsent();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "MySQL"));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      yield* play
        .expect(
          Locator.text("'schema.sql' exceeds the 4 bytes attachment limit.", { exact: false }),
        )
        .toExist();
      assert.lengthOf(answeredQuestions(play), 0);

      yield* advertiseFileLimit(50 * 1024 * 1024);
      yield* TestClock.adjust("1 second");
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      yield* play
        .expect(
          Locator.text("Wait for attachments to finish uploading, or remove failed uploads.", {
            exact: false,
          }),
        )
        .toExist();
      assert.lengthOf(server.attachments.uploads, 2);
    }).pipe(Effect.provide(playComposer({ attachments: { upload: () => Effect.never } }))),
);

it.effect(
  "an answer's @ search stays open across a space while a name still fits, as the prompt's does",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      const notes = HtmlLocator.role("option", { name: /My Notes\.md/ });
      yield* play.mounted(MountPromptEditor, edited("Look at @My"));
      yield* play.expect(notes).toExist();
      yield* play.mounted(MountPromptEditor, edited("Look at @My "));
      yield* play.mounted(MountPromptEditor, edited("Look at @My No"));
      yield* play.expect(notes).toExist();
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(
      Effect.provide(
        playComposer({
          workspace: {
            files: { ...WORKSPACE_FILES, "docs/My Notes.md": "# Notes\n" },
            searches: {
              My: ["docs/My Notes.md"],
              "My ": ["docs/My Notes.md"],
              "My No": ["docs/My Notes.md"],
            },
          },
        }),
      ),
    ),
);

it.effect("a question refuses files while it cannot take them, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        ...askedQuestion,
        questions: askedQuestion.questions.map((question) => ({
          ...question,
          allowCustomAnswer: false,
        })),
      },
    });
    yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
    yield* play
      .expect(Locator.text("This question cannot accept attachments.", { exact: false }))
      .toExist();
    assert.strictEqual((yield* PlayServers).primary.attachments.uploads.length, 0);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a question refuses files until the server's config says whether answers take them", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
    yield* play
      .expect(Locator.text("This question cannot accept attachments.", { exact: false }))
      .toExist();
    assert.strictEqual((yield* PlayServers).primary.attachments.uploads.length, 0);
  }).pipe(
    Effect.provide(
      playComposer({ transport: (host) => host.setDeferInitialConfig(Deferred.makeUnsafe()) }),
    ),
  ),
);

it.effect("a typed answer comes from the prompt, leaving the thread's draft alone", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.mounted(MountPromptEditor, edited("MySQL"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "MySQL"));
    yield* play.expect(Locator.text("Which suites?", { exact: false })).toExist();
    assert.strictEqual(yield* threadDraftText, "");
    yield* play.click(HtmlLocator.role("button", { name: "Previous question" }));
    assert.strictEqual(yield* editorValue, "MySQL");
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked over typed text sets the text aside in the thread's draft, and undo takes it back",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Maybe both?"));
      yield* play.click(option("Postgres"));
      yield* play.expect(Locator.text("Your typed text was set aside", { exact: false })).toExist();
      assert.strictEqual(yield* threadDraftText, "Maybe both?");
      // Typing (or undoing) the answer back to the set-aside text takes it out of the draft.
      yield* play.mounted(MountPromptEditor, edited("Maybe both?"));
      yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "false");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked over typed text sets the answer's files aside with it, and undo brings them back, as apps/web",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
      });
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Maybe this"));
      yield* play.drop(surface, { files: [new File(["hi"], "shade.sql")] });
      yield* play.click(option("Postgres"));
      yield* play.expect(Locator.text("Your typed text was set aside", { exact: false })).toExist();
      // Still uploading when set aside, it lands in the thread's draft.
      yield* Deferred.succeed(uploaded, undefined);
      yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "true");
      const aside = Option.getOrThrow(yield* api.loadDraft(key));
      assert.strictEqual(aside.text, "Maybe this");
      assert.deepStrictEqual(
        aside.attachments.map((attachment) => attachment.name),
        ["shade.sql"],
      );
      yield* play.expect(Locator.text("shade.sql", { exact: false })).toBeAbsent();
      yield* play.mounted(MountPromptEditor, edited("Maybe this"));
      yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "false");
      assert.isTrue(Option.isNone(yield* api.loadDraft(key)));
      yield* play.expect(Locator.text("shade.sql", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect("an option picked over a files-only answer sets the files aside [#49517]", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.drop(surface, { files: [new File(["hi"], "shade.sql")] });
    yield* play.click(option("Postgres"));
    yield* play.expect(option("Postgres")).toHaveAttribute("aria-pressed", "true");
    yield* TestClock.adjust("300 millis");
    const aside = Option.getOrThrow(
      yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      ),
    );
    assert.deepStrictEqual(
      aside.attachments.map((attachment) => attachment.name),
      ["shade.sql"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("dictating while a question is open fills its answer, not the thread's draft", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.mounted(MountPromptEditor, edited("Use"));
    yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    assert.strictEqual(yield* editorValue, "Use MySQL");
    yield* TestClock.adjust("300 millis");
    assert.strictEqual(yield* threadDraftText, "");
  }).pipe(Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("MySQL") } }))),
);

it.effect(
  "a question's dictation fills the answer it started on after the card moves on, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* chooseEnvironmentVoice;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Use"));
      yield* play.click(HtmlLocator.role("button", { name: "Start voice input" }));
      yield* speak;
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Use"));
      yield* play.expect(Locator.text("Which suites?", { exact: false })).toExist();
      yield* play.click(option("unit"));
      // The answers wait for the first question's transcript.
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.lengthOf(answeredQuestions(play), 0);
      yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const [answered] = answeredQuestions(play);
      assert.deepStrictEqual(answered?.answers, {
        db: "Use MySQL",
        tests: ["unit"],
      });
    }).pipe(Effect.provide(playComposer({ voice: { transcribe: () => Effect.succeed("MySQL") } }))),
);

it.effect("a question that arrives while the user types waits until typing pauses", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship"));
    play.root.setProps(askedProps);
    // The next keys still go to the draft, not to the question's answer.
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
    yield* TestClock.adjust("1500 millis");
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    assert.strictEqual(yield* threadDraftText, "Ship it");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a quote cited while a choice-only question is open is refused with a toast", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      pendingQuestion: {
        ...askedQuestion,
        questions: askedQuestion.questions.map((question) => ({
          ...question,
          allowCustomAnswer: false,
        })),
      },
    });
    const inbox = yield* PreviewComposerInbox;
    yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
    yield* play.expect(Locator.text("The composer is not ready", { exact: false })).toExist();
    yield* TestClock.adjust("300 millis");
    assert.strictEqual(yield* threadDraftText, "");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a dismissible question is dismissed without an answer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss question without answering" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "DismissedQuestion"),
      [ComposerEvents.DismissedQuestion({ requestId: askedQuestion.requestId })],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "in full access, a file an answer cannot take goes into the answer as its path [#49745]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...askedProps,
        runtimeMode: "full-access",
      });
      yield* play.drop(surface, { files: [scanLog()] });
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      assert.strictEqual(yield* editorValue, "[scan.log](/Users/me/scan.log) ");
      yield* TestClock.adjust("300 millis");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: withoutUploads,
          ...onThisComputer(SCAN_LOG),
        }),
      ),
    ),
);

it.effect(
  "a paste into an answer puts the text in the answer and the downloaded picture in its files",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, pastedIntoAnswer("", "one"));
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "Like ");
      assert.strictEqual(yield* threadDraftText, "");
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Like "));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answerFiles(play), ["one.png"]);
    }).pipe(Effect.provide(laptopHolding({ one: ONE_PIXEL_PNG }))),
);

it.effect(
  "a terminal chip pasted into an answer reaches the agent with its text, as apps/web (#63149)",
  () =>
    Effect.gen(function* () {
      const record = terminalContextRecord({
        id: "terminal-1",
        terminalId: "term-1",
        terminalLabel: "Terminal 1",
        lineStart: 5,
        lineEnd: 6,
        text: "npm test failed\nAssertionError: expected false to be true",
      });
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, {
        _tag: "PastedContext",
        text: `See ${formatComposerContextReference(record)}`,
        context: {
          version: 1,
          source: { environmentId: PRIMARY_ENVIRONMENT_ID },
          records: [record],
        },
        selection: { start: 0, end: 0 },
      });
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const [answered] = answeredQuestions(play);
      assert.include(
        String(answered?.answers.db),
        "5 | npm test failed\n6 | AssertionError: expected false to be true",
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "an option picked while a pasted screenshot downloads keeps it off the question [#49639]",
  () => {
    const downloaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, pastedIntoAnswer("", "one"));
      yield* play.click(option("Postgres"));
      yield* Deferred.succeed(downloaded, undefined);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("200 millis");
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const [answered] = answeredQuestions(play);
      assert.deepStrictEqual(answered?.answers, { db: "Postgres", tests: ["unit"] });
      assert.deepStrictEqual(answerFiles(play), []);
      assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 0);
    }).pipe(
      Effect.provide(laptopHolding({ one: Effect.as(Deferred.await(downloaded), ONE_PIXEL_PNG) })),
    );
  },
);

it.effect("a screenshot set aside by an option stays out of a replacement answer [#49906]", () => {
  const stale = Deferred.makeUnsafe<void>();
  const current = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, askedProps);
    yield* play.mounted(MountPromptEditor, pastedIntoAnswer("", "one"));
    yield* play.click(option("Postgres"));
    yield* TestClock.adjust("200 millis");
    yield* play.click(HtmlLocator.role("button", { name: "Previous question" }));
    yield* play.mounted(MountPromptEditor, edited("Other "));
    yield* play.mounted(MountPromptEditor, pastedIntoAnswer("Other ", "two"));
    yield* Deferred.succeed(stale, undefined);
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(current, undefined);
    yield* TestClock.adjust("1 second");
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
    yield* play.click(option("unit"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
    assert.deepStrictEqual(answerFiles(play), ["two.png"]);
  }).pipe(
    Effect.provide(
      laptopHolding({
        one: Effect.as(Deferred.await(stale), ONE_PIXEL_PNG),
        two: Effect.as(Deferred.await(current), ONE_PIXEL_PNG),
      }),
    ),
  );
});

it.effect(
  "an answer's picture set aside while it prepares calls off the draft's held send [#51677]",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const draft = draftComposerProps(PRIMARY_ENVIRONMENT_ID);
      const play = yield* HtmlPlay.make(HostedComposer, draft);
      yield* play.mounted(MountPromptEditor, edited("Look at this"));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* TestClock.adjust("1 second");
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, yield* editorValue));
      play.root.setProps({ ...draft, pendingQuestion: askedQuestion });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      // The question waits out the typing pause before it takes the prompt.
      yield* TestClock.adjust("1500 millis");
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      yield* play.mounted(MountPromptEditor, edited("Like this"));
      yield* play.drop(surface, { files: [pngFile("answer.png")] });
      // The picked option sets the answer and its picture aside into the draft, ending the hold.
      yield* play.click(option("Postgres"));
      yield* Deferred.succeed(uploaded, undefined);
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.text("Which suites?", { exact: false })).toExist();
      assert.isFalse(play.root.emitted.some((event) => event._tag === "SubmittedPrompt"));
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect(
  "restoring a custom answer brings back a picture set aside while it uploads [#49643]",
  () => {
    const uploaded = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const play = yield* HtmlPlay.make(HostedComposer, askedProps);
      yield* play.mounted(MountPromptEditor, edited("Like this"));
      yield* play.drop(surface, { files: [pngFile("shot.png")] });
      yield* play.click(option("Postgres"));
      yield* TestClock.adjust("200 millis");
      // Back on the question, undo brings the answer back while the picture is still uploading.
      yield* play.click(HtmlLocator.role("button", { name: "Previous question" }));
      yield* play.mounted(MountPromptEditor, edited("Like this"));
      yield* Deferred.succeed(uploaded, undefined);
      yield* TestClock.adjust("1 second");
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const saved = yield* api.loadDraft(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      );
      assert.lengthOf(Option.getOrNull(saved)?.attachments ?? [], 0);
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Like this"));
      yield* play.click(option("unit"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      assert.deepStrictEqual(answerFiles(play), ["shot.png"]);
    }).pipe(
      Effect.provide(
        playComposer({ attachments: { upload: () => Effect.as(Deferred.await(uploaded), 200) } }),
      ),
    );
  },
);

it.effect("a question no longer discards a voice note being recorded, as apps/web [#56073]", () =>
  Effect.gen(function* () {
    yield* chooseEnvironmentVoice;
    yield* recordRawAudio;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: "Record audio" }));
    play.root.setProps(askedProps);
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    yield* speak;
    yield* play.click(HtmlLocator.role("button", { name: "Stop voice input" }));
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    // The note belongs to the thread's draft, not the question's answer.
    assert.match(yield* threadDraftText, /^\[Voice\]\(t3-context:/);
    assert.strictEqual(yield* editorValue, "");
  }).pipe(Effect.provide(playComposerHearingAudio)),
);

// apps/web's returnUnsentAnswersToThreadDraft, through the app: thread-1 waits on a question.
const OPEN_QUESTION = {
  id: RuntimeRequestId.make("req-open"),
  nodeId: NodeId.make("node-question"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input" as const,
  status: "pending" as const,
  responseCapability: { type: "message" as const },
  createdAt: Timeline.at(1),
  resolvedAt: null,
};

const appAskingTimeline = {
  projection: {
    runtimeRequests: [OPEN_QUESTION],
    visibleTurnItems: [
      Timeline.item("thread-1", 1, {
        id: "question-card",
        type: "user_input_request",
        status: "running",
        completedAt: null,
        requestId: OPEN_QUESTION.id,
        questions: [
          {
            id: "db",
            header: "Database",
            question: "Which database?",
            options: [{ label: "SQLite", description: "Local" }],
            allowCustomAnswer: true,
          },
        ],
      }),
    ],
  },
};

const appAsking = threadApp({
  url: "/local/thread-1",
  primary: {
    shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })] },
    threads: { timelines: { "thread-1": appAskingTimeline } },
  },
});

it.effect("a dismissed question's typed answer goes back to the thread's draft [#63567]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    yield* play.mounted(MountPromptEditor, edited("Use MySQL"));
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss question without answering" }));
    yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
    assert.strictEqual(yield* editorValue, "Use MySQL");
    assert.strictEqual(yield* threadDraftText, "Use MySQL");
  }).pipe(Effect.provide(appAsking)),
);

// The server refuses the dismissal, so the question stays open after the option's pause.
const sentCommandTypes: Array<string> = [];
const appRefusingDismissal = threadApp({
  url: "/local/thread-1",
  primary: {
    shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })] },
    threads: { timelines: { "thread-1": appAskingTimeline } },
    commands: {
      decide: (command) => {
        sentCommandTypes.push(command.type);
        return command.type === "thread.user-input.dismiss"
          ? Effect.fail(refusal(command, "busy", "dispatch"))
          : Effect.void;
      },
    },
  },
});

it.effect("an option picked just before Dismiss is not sent after the pause, as apps/web", () =>
  Effect.gen(function* () {
    sentCommandTypes.length = 0;
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    yield* play.click(option("SQLite"));
    yield* play.click(HtmlLocator.role("button", { name: "Dismiss question without answering" }));
    yield* TestClock.adjust("200 millis");
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    assert.include(sentCommandTypes, "thread.user-input.dismiss");
    assert.notInclude(sentCommandTypes, "runtime-request.respond");
  }).pipe(Effect.provide(appRefusingDismissal)),
);

const appAskingBesideAnother = threadApp({
  url: "/local/thread-1",
  primary: {
    shell: {
      threads: [
        thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" }),
        thread({ id: "thread-2", projectId: "proj-1", title: "Other thread" }),
      ],
    },
    threads: {
      timelines: {
        "thread-1": appAskingTimeline,
        "thread-2": { projection: {} },
      },
    },
  },
});

/** Answers thread-1's question, leaves for thread-2 until thread-1's view is gone, then the question expires. */
const answerThenLeaveUntilExpired = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
  yield* play.mounted(MountPromptEditor, edited("Use MySQL"));
  return yield* leaveUntilExpired(play);
});

const leaveUntilExpired = Effect.fnUntraced(function* (
  play: Pick<HtmlPlay.HtmlPlay<unknown, unknown, unknown>, "expect">,
) {
  const router = yield* Router.Router;
  yield* router.push(
    threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
  );
  // The hidden thread view, and its composer, go once their idle time runs out.
  yield* TestClock.adjust(THREAD_SNAPSHOT_IDLE_TTL_MS + 1_000);
  yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
  (yield* PlayServers).primary.threads.emit("thread-1", [
    {
      type: "runtime-request.updated",
      threadId: ThreadId.make("thread-1"),
      occurredAt: Timeline.at(30),
      payload: { ...OPEN_QUESTION, status: "expired", resolvedAt: Timeline.at(30) },
    },
  ]);
  yield* play.expect(Locator.text("Other thread", { exact: false })).toExist();
  return { play, router };
});

it.effect(
  "a question that closes while its thread is away gives its answer to the draft once",
  () =>
    Effect.gen(function* () {
      const { play, router } = yield* answerThenLeaveUntilExpired;
      yield* router.push(
        threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      );
      yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
      assert.strictEqual(yield* editorValue, "Use MySQL");
      assert.strictEqual(yield* threadDraftText, "Use MySQL");
    }).pipe(Effect.provide(appAskingBesideAnother)),
);

it.effect(
  "a question that closes while its thread is away still has its typed answer in the composer after a reload",
  () =>
    Effect.gen(function* () {
      const saved = yield* Effect.gen(function* () {
        yield* answerThenLeaveUntilExpired;
        return yield* storedLocally;
      }).pipe(Effect.provide(appAskingBesideAnother));

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Asking thread", { exact: false })).toExist();
        assert.strictEqual(yield* editorValue, "Use MySQL");
      }).pipe(
        Effect.provide(
          threadApp({
            url: "/local/thread-1",
            storage: { local: saved.local ?? {} },
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })],
              },
              threads: {
                timelines: {
                  "thread-1": {
                    projection: {
                      runtimeRequests: [
                        { ...OPEN_QUESTION, status: "expired", resolvedAt: Timeline.at(30) },
                      ],
                    },
                  },
                },
              },
            },
          }),
        ),
      );
    }),
);

it.effect(
  "a file given to an open question is still on its answer when the thread comes back",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
      const router = yield* Router.Router;
      yield* router.push(
        threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
      );
      yield* TestClock.adjust(THREAD_SNAPSHOT_IDLE_TTL_MS + 1_000);
      yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
      yield* router.push(
        threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      );
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
    }).pipe(Effect.provide(appAskingBesideAnother)),
);

it.effect(
  "a file given to a question that closes while its thread is away is in the composer after a reload",
  () =>
    Effect.gen(function* () {
      const saved = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
        yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
        yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
        assert.strictEqual((yield* PlayServers).primary.attachments.uploads.length, 1);
        yield* leaveUntilExpired(play);
        return yield* storedLocally;
      }).pipe(Effect.provide(appAskingBesideAnother));

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Asking thread", { exact: false })).toExist();
        yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
      }).pipe(
        Effect.provide(
          threadApp({
            url: "/local/thread-1",
            storage: { local: saved.local ?? {} },
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })],
              },
              threads: {
                timelines: {
                  "thread-1": {
                    projection: {
                      runtimeRequests: [
                        { ...OPEN_QUESTION, status: "expired", resolvedAt: Timeline.at(30) },
                      ],
                    },
                  },
                },
              },
            },
          }),
        ),
      );
    }),
);

const appAskingUploadsHang = threadApp({
  url: "/local/thread-1",
  primary: {
    shell: {
      threads: [
        thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" }),
        thread({ id: "thread-2", projectId: "proj-1", title: "Other thread" }),
      ],
    },
    threads: {
      timelines: {
        "thread-1": appAskingTimeline,
        "thread-2": { projection: {} },
      },
    },
    attachments: { upload: () => Effect.never },
  },
});

/** Answers the open question with "MySQL" and presses Submit. */
const submitAnswer = Effect.fnUntraced(function* (
  play: Pick<HtmlPlay.HtmlPlay<unknown, unknown, unknown>, "mounted" | "click">,
) {
  yield* play.mounted(MountPromptEditor, edited("MySQL"));
  yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
});

it.effect(
  "a question's file still uploading at a reload comes back to attach again and holds the answer, as apps/web",
  () =>
    Effect.gen(function* () {
      const saved = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
        yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
        yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
        yield* TestClock.adjust("1 second");
        return yield* storedLocally;
      }).pipe(Effect.provide(appAskingUploadsHang));

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
        yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
        yield* play
          .expect(HtmlLocator.role("button", { name: "Retry upload for notes.txt" }))
          .toBeAbsent();
        yield* submitAnswer(play);
        yield* play
          .expect(Locator.text("Attach the interrupted file again or remove it", { exact: false }))
          .toExist();
        // Picked again, the file takes its marker's row and uploads.
        yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
        yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toHaveCount(1);
        assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 1);
      }).pipe(
        Effect.provide(
          threadApp({
            url: "/local/thread-1",
            storage: { local: saved.local ?? {} },
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })],
              },
              threads: { timelines: { "thread-1": appAskingTimeline } },
              attachments: { upload: () => Effect.never },
            },
          }),
        ),
      );
    }),
);

/** The images apps/web's composer drafts file holds, by draft. */
const decodeSavedImageDrafts = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.Struct({
        draftsByThreadKey: Schema.Record(
          Schema.String,
          Schema.Struct({
            attachments: Schema.optional(
              Schema.Array(
                Schema.Struct({ name: Schema.String, dataUrl: Schema.optional(Schema.String) }),
              ),
            ),
          }),
        ),
      }),
    }),
  ),
);

it.effect(
  "a question's image still uploading at a reload keeps its bytes and uploads again, as apps/web",
  () =>
    Effect.gen(function* () {
      const saved = yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
        yield* play.drop(surface, { files: [pngFile("shot.png")] });
        yield* play.expect(HtmlLocator.role("button", { name: "Remove shot.png" })).toExist();
        yield* TestClock.adjust("1 second");
        return yield* storedLocally;
      }).pipe(Effect.provide(appAskingUploadsHang));
      // apps/web's draft of the question's answer holds the image's bytes, not yet uploaded, in
      // the picture entry it names.
      const drafts = decodeSavedImageDrafts(saved.local?.[COMPOSER_DRAFTS_KEY] ?? "");
      const images = Object.values(drafts.state.draftsByThreadKey).flatMap(
        (entry) => entry.attachments ?? [],
      );
      const pictureKey = images.find((image) => image.name === "shot.png")?.dataUrl ?? "";
      assert.isTrue(pictureKey.startsWith(APPS_WEB_DRAFT_IMAGE_PREFIX));
      assert.match(saved.local?.[pictureKey] ?? "", /^data:image/);

      yield* Effect.gen(function* () {
        const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
        yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
        yield* play.expect(HtmlLocator.role("button", { name: "Remove shot.png" })).toExist();
        yield* submitAnswer(play);
        yield* play
          .expect(
            Locator.text("Wait for attachments to finish uploading, or remove failed uploads.", {
              exact: false,
            }),
          )
          .toExist();
        yield* play
          .expect(Locator.text("Attach the interrupted file again or remove it", { exact: false }))
          .toBeAbsent();
        assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 1);
      }).pipe(
        Effect.provide(
          threadApp({
            url: "/local/thread-1",
            storage: { local: saved.local ?? {} },
            primary: {
              shell: {
                threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })],
              },
              threads: { timelines: { "thread-1": appAskingTimeline } },
              attachments: { upload: () => Effect.never },
            },
          }),
        ),
      );
    }),
);

it.effect(
  "a question's file still uploading when its thread is left keeps uploading when it comes back, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      yield* play.drop(surface, { files: [new File(["hi"], "notes.txt")] });
      yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
      const router = yield* Router.Router;
      yield* router.push(
        threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
      );
      yield* TestClock.adjust(THREAD_SNAPSHOT_IDLE_TTL_MS + 1_000);
      yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
      yield* router.push(
        threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      );
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
      yield* submitAnswer(play);
      yield* play
        .expect(
          Locator.text("Wait for attachments to finish uploading, or remove failed uploads.", {
            exact: false,
          }),
        )
        .toExist();
      assert.lengthOf((yield* PlayServers).primary.attachments.uploads, 1);
    }).pipe(Effect.provide(appAskingUploadsHang)),
);

it.effect("a question the provider lets expire gives its typed answer to the thread's draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
    yield* play.mounted(MountPromptEditor, edited("Use MySQL"));
    const server = (yield* PlayServers).primary;
    server.threads.emit("thread-1", [
      {
        type: "runtime-request.updated",
        threadId: ThreadId.make("thread-1"),
        occurredAt: Timeline.at(30),
        payload: { ...OPEN_QUESTION, status: "expired", resolvedAt: Timeline.at(30) },
      },
    ]);
    yield* play.expect(Locator.text("Which database?", { exact: false })).toBeAbsent();
    assert.strictEqual(yield* editorValue, "Use MySQL");
    assert.strictEqual(yield* threadDraftText, "Use MySQL");
  }).pipe(Effect.provide(appAsking)),
);

const appAskingWithLink = threadApp({
  url: "/local/thread-1",
  primary: {
    shell: { threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })] },
    threads: {
      timelines: {
        "thread-1": {
          projection: {
            runtimeRequests: [OPEN_QUESTION],
            visibleTurnItems: [
              Timeline.item("thread-1", 1, {
                id: "question-card",
                type: "user_input_request",
                status: "running",
                completedAt: null,
                requestId: OPEN_QUESTION.id,
                questions: [
                  {
                    id: "db",
                    header: "Database",
                    question: "Which database does [schema.ts](src/schema.ts#L3) need?",
                    options: [{ label: "SQLite", description: "Local" }],
                    allowCustomAnswer: true,
                  },
                ],
              }),
            ],
          },
        },
      },
    },
  },
});

it.effect("a file link in an open question opens in the file dialog, as a chat link does", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(Locator.text("Database", { exact: false })).toExist();
    yield* play.mounted(
      Locator.inside(
        Locator.attr("data-chat-composer-top-drawer", "true"),
        Locator.className("t3-chat-markdown"),
      ),
      DrawChatMarkdown,
      {
        _tag: "chip",
        target: {
          anchorId: "t3-chat-file-link-1",
          path: "/workspace/codething-mvp/src/schema.ts",
          targetPath: "/workspace/codething-mvp/src/schema.ts:3",
          line: 3,
          column: null,
          isDirectory: false,
          relativePath: "src/schema.ts:3",
          media: null,
        },
        gesture: "open",
        x: 0,
        y: 0,
      },
    );
    yield* play.expect(HtmlLocator.role("dialog")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Open in panel" })).toExist();
  }).pipe(Effect.provide(appAskingWithLink)),
);

it.effect(
  "`/side` typed as a question's answer starts a side chat and clears the answer, as apps/web [#67996]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        pendingQuestion: answerQuestion,
      });
      yield* play.mounted(MountPromptEditor, edited("/side what is this"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit" }));
      const fork = server.commands.log.find((command) => command.type === "thread.fork");
      assert.isDefined(fork);
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "StartedSideChat"),
        [
          ComposerEvents.StartedSideChat({
            threadId: fork?.type === "thread.fork" ? fork.targetThreadId : ThreadId.make(""),
          }),
        ],
      );
      assert.lengthOf(answeredQuestions(play), 0);
      assert.deepStrictEqual(
        server.commands.messages().map((message) => message.text),
        ["what is this"],
      );
      // The question still waits, with an empty answer; the thread's draft was never touched.
      yield* play.expect(Locator.text("Which database?", { exact: false })).toExist();
      assert.strictEqual(yield* editorValue, "");
      assert.strictEqual(yield* threadDraftText, "");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a multi-select question that allows one pick submits only one, as apps/web (#68848)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const submit = HtmlLocator.role("button", { name: "Submit" });
      yield* play.click(HtmlLocator.role("button", { name: /^SQLite/ }));
      yield* play.expect(submit).toHaveAttribute("disabled", false);
      yield* play.click(HtmlLocator.role("button", { name: /^Postgres/ }));
      yield* play.expect(submit).toHaveAttribute("disabled", "");
    }).pipe(
      Effect.provide(
        threadApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Asking thread" })],
            },
            threads: {
              timelines: {
                "thread-1": {
                  projection: {
                    runtimeRequests: [OPEN_QUESTION],
                    visibleTurnItems: [
                      Timeline.item("thread-1", 1, {
                        id: "question-card",
                        type: "user_input_request",
                        status: "running",
                        completedAt: null,
                        requestId: OPEN_QUESTION.id,
                        questions: [
                          {
                            id: "db",
                            header: "Database",
                            question: "Which database?",
                            options: [
                              { label: "SQLite", description: "Local" },
                              { label: "Postgres", description: "Hosted" },
                            ],
                            multiSelect: true,
                            maxSelections: 1,
                            allowCustomAnswer: false,
                          },
                        ],
                      }),
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    ),
);
