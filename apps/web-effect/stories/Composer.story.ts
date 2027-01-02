import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderUploadFeedbackError } from "@t3tools/contracts/provider";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Html from "effect/ui/html/Html";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestMediaQueries from "effect/ui/html/testing/TestMediaQueries";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { AppNoDeps } from "../src/components/App.ts";
import { ComposerEvents } from "../src/components/Composer.ts";
import { AppRoute, threadRoute } from "../src/routes.ts";
import { ComposerAsk } from "../src/components/composer/composerState.ts";
import { reviewCommentContextId } from "../src/components/panel/reviewCommentContext.ts";
import { ReviewCommentInbox } from "../src/components/composer/reviewComments.ts";
import { explainPullRequestHandoff } from "../src/components/pullRequest/pullRequestHandoff.ts";

import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { TrackHighlightedDescription } from "../src/components/composer/ComposerControls.ts";
import { PreviewComposerInbox } from "../src/components/preview/PreviewComposerInbox.ts";
import { NewThreadView, NewThreadProps } from "../src/components/NewThreadView.ts";
import { THREAD_DRAG_TYPE } from "../src/components/sidebar/SidebarRows.ts";
import * as ComposerApi from "../src/services/ComposerApi.ts";
import { Toast } from "../src/ui/index.ts";
import { Confirmations } from "../src/ui/Confirmations.ts";
import { TrackCitationSource } from "../src/components/composer/ComposerCitations.ts";
import { I18n } from "../src/i18n/I18n.ts";
import { DEFAULT_CAPABILITIES, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  CLEAN_MAIN_CHECKOUT,
  CODEX_ENCODED,
  provider,
  replay,
  thread,
  refusal,
} from "../testkit/FakeServer.ts";

import {
  COPIED_SHOT,
  HostedComposer,
  answerQuote,
  chooseEnvironmentVoice,
  commentMic,
  composerApp,
  edited,
  expectDraft,
  editorCodeLanguage,
  editorValue,
  modelOptions,
  pastedFrom,
  playComposer,
  playComposerWithCodex,
  queuedRows,
  sentMessages,
  shownToast,
  submitRequested,
  threadComposerProps,
} from "../testkit/ComposerHost.ts";
import { storedInTab } from "../testkit/FakeBrowser.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";

const HostedNewThreadView = Html.component({
  name: "HostedNewThreadView",
  props: NewThreadProps,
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
                view: () => NewThreadView(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer]));

const linkedPullRequest = Schema.decodeSync(ThreadPullRequestLink)({
  host: "github.com",
  repository: "owner/other",
  number: 900,
  url: "https://github.com/owner/other/pull/900",
  source: "agent",
  linkedAt: "2026-01-01T00:00:00.000Z",
  snapshot: {
    state: "open",
    title: "Fix parser",
    headBranch: "fix-parser",
    baseBranch: "release-2026",
    isDraft: false,
    updatedAt: "2026-01-02T00:00:00.000Z",
    syncedAt: "2026-01-02T00:00:00.000Z",
  },
  stack: null,
});

const composerSurface = Locator.attr("data-chat-composer-surface", "true");
const composerPrompt = Locator.attr("data-composer-prompt", "true");
const restingPicker = Locator.inside(
  Locator.attr("data-chat-composer-resting-controls", "true"),
  Locator.attr("data-chat-provider-model-picker", "true"),
);

/** Opens a comment on a quote of the thread's answer and checks whether it offers the mic. */
const expectCommentMic = Effect.fn("expectCommentMic")(function* (destinationChosen: boolean) {
  if (destinationChosen) yield* chooseEnvironmentVoice;
  const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
  const inbox = yield* PreviewComposerInbox;
  yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
  yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
  yield* play.expect(HtmlLocator.label("Comment on selected text")).toExist();
  const mic = play.expect(commentMic);
  yield* destinationChosen ? mic.toExist() : mic.toBeAbsent();
}, Effect.provide(playComposer()));

const consumeFork = (seq: number) => ({
  seq,
  ask: ComposerAsk.ConsumeFork({
    expected: "/fork",
    rangeStart: 0,
    rangeEnd: 5,
    sourceThreadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-1"),
  }),
});
const forkEvents = (play: { readonly root: { readonly emitted: ReadonlyArray<ComposerEvents> } }) =>
  play.root.emitted.filter(
    (event) =>
      event._tag === "RequestedFork" ||
      event._tag === "ConfirmedFork" ||
      event._tag === "HandledRequest",
  );

it.effect(
  "the # menu lists the thread's linked pull requests first, found by target branch too, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        threadPullRequests: [linkedPullRequest],
      });
      yield* play.mounted(MountPromptEditor, edited("#9"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(Locator.text("Fix parser", { exact: false })).toExist();
      yield* play.mounted(MountPromptEditor, edited("#release-2026"));
      yield* TestClock.adjust("200 millis");
      yield* play.expect(Locator.text("Fix parser", { exact: false })).toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("on a phone the resting composer is one row that opens on a press", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(width < 40rem)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(Locator.text("Ask anything...", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toBeAbsent();
    // apps/web keeps the model picker in the resting card, and opening it leaves the card resting.
    yield* play.click(restingPicker);
    yield* play.expect(restingPicker).toHaveAttribute("aria-expanded", "true");
    yield* play
      .expect(composerSurface)
      .toHaveAttribute("data-chat-composer-mobile-collapsed", "true");
    yield* play.click(HtmlLocator.role("button", { name: "Expand composer" }));
    yield* play.expect(HtmlLocator.role("button", { name: "Expand composer" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
    // A focusout handler on the prompt kept the surface from seeing focus leave, so it never rested.
    yield* play.fire(composerPrompt, "focusout");
    yield* play
      .expect(composerSurface)
      .toHaveAttribute("data-chat-composer-mobile-collapsed", "true");
  }).pipe(Effect.provide(Layer.merge(playComposer(), TestMediaQueries.layer))),
);

it.effect("a phone's resting composer shows an offered prompt suggestion [#49796]", () =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set("(width < 40rem)", true);
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play
      .expect(HtmlLocator.role("button", { name: "Expand composer" }))
      .toHaveText("Run the tests");
  }).pipe(
    Effect.provide(
      Layer.merge(
        playComposer({ threads: { suggestion: "Run the tests" } }),
        TestMediaQueries.layer,
      ),
    ),
  ),
);

it.effect(
  "Ctrl+Enter sends the first queued message, and sends the draft with none queued [#49707]",
  () =>
    Effect.gen(function* () {
      const ctrlEnter = { ctrl: true, code: "Enter" } as const;
      const queued = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        hasQueuedMessages: true,
      });
      yield* queued.mounted(MountPromptEditor, edited("Ship"));
      yield* queued.keydown(HtmlLocator.label("Message"), "Enter", ctrlEnter);
      yield* queued.mounted(MountPromptEditor, submitRequested(1, "Ship"));
      assert.strictEqual((yield* sentMessages).length, 0);

      const empty = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* empty.mounted(MountPromptEditor, edited("Ship"));
      yield* empty.keydown(HtmlLocator.label("Message"), "Enter", ctrlEnter);
      yield* empty.mounted(MountPromptEditor, submitRequested(1, "Ship"));
      assert.strictEqual((yield* sentMessages).length, 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a sent message keeps the indentation of its first line [#49803]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("\n    if (ready) {\n      ship();\n    }\n"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.deepStrictEqual(
      (yield* sentMessages).map((message) => message.text),
      ["    if (ready) {\n      ship();\n    }"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a file dropped on the composer attaches, not as a folder", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [file] });
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
    yield* play
      .expect(Locator.text("Type the folder path with @ instead.", { exact: false }))
      .toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("files the provider can't take are refused before they are read", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const image = new File([new Uint8Array(4)], "photo.jxl", { type: "image/jxl" });
    yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), { files: [image] });
    yield* play
      .expect(
        Locator.text(
          "'photo.jxl' is not a supported image type. Attach GIF, HEIC, HEIF, JPEG, PNG, or WebP images.",
          { exact: false },
        ),
      )
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Remove photo.jxl" })).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Attach is hidden when the server takes no uploads", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Attach files" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: { capabilities: { repositoryIdentity: true } },
      }),
    ),
  ),
);

it.effect(
  "a New worktree draft has the server prepare its worktree while the message is typed, and a draft in the checkout does not",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedNewThreadView, {
        projects: [
          {
            id: ProjectId.make("proj-1"),
            environmentId: PRIMARY_ENVIRONMENT_ID,
            title: "codething-mvp",
            workspaceRoot: "/workspace/codething-mvp",
            defaultProvider: ProviderInstanceId.make("devReplay"),
            defaultModel: "showcase",
          },
        ],
        modelOptions,
        primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
      });
      yield* play.expect(Locator.text("What should we build in", { exact: false })).toExist();
      yield* play.mounted(MountPromptEditor, edited("Ship"));
      assert.deepStrictEqual(server.sourceControl.worktreesAhead, []);

      yield* play.click(HtmlLocator.role("button", { name: "Workspace" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "New worktree" }));
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      assert.deepStrictEqual(server.sourceControl.worktreesAhead.at(0), {
        cwd: "/workspace/codething-mvp",
        refName: "main",
        // New worktree starts from the remote's commit where the checkout has one.
        startFromOrigin: true,
        path: null,
        ahead: true,
      });
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/new",
          primary: {
            sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
            capabilities: { ...DEFAULT_CAPABILITIES, createWorktreeAhead: true },
            serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, fastWorktreeCheckout: true } },
          },
        }),
      ),
    ),
);

/** A ref list whose first `failures` reads fail, then lists `main` and `feature` of 5 refs. */
const flakyRefs = (failures: number) => {
  let left = failures;
  return {
    [WS_METHODS.vcsListRefs]: (input: { readonly cwd: string }) => {
      if (left > 0) {
        left -= 1;
        return Effect.fail(
          new GitCommandError({
            operation: "listRefs",
            command: "git for-each-ref",
            cwd: input.cwd,
            detail: "Git is busy.",
          }),
        );
      }
      return Effect.succeed({
        isRepo: true,
        hasPrimaryRemote: true,
        refs: [
          { name: "main", current: true, isDefault: true, worktreePath: null },
          { name: "feature", current: false, isDefault: false, worktreePath: null },
        ],
        nextCursor: 2,
        totalCount: 5,
      });
    },
  };
};

it.effect(
  "the new-thread branch picker says when its refs could not load, then how many of them show once a retry reads them, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedNewThreadView, workspaceProps);
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "composer-context-strip"),
          HtmlLocator.role("button", { name: /^Branch:/ }),
        ),
      );
      yield* play.expect(Locator.text("Could not load refs.")).toExist();
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.text("Showing 2 of 5 refs")).toExist();
      yield* play.expect(Locator.text("Could not load refs.")).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/new",
          primary: { sourceControl: { vcs: CLEAN_MAIN_CHECKOUT }, answers: flakyRefs(1) },
        }),
      ),
    ),
);

it.effect(
  "a first New worktree send waits out a failed ref lookup and starts from the default branch it then finds, as apps/web",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedNewThreadView, workspaceProps);
      yield* play.expect(workspaceShows("New worktree")).toExist();
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
      assert.lengthOf(server.commands.launches, 0);
      yield* play
        .expect(Locator.text("Select a base branch before sending in New worktree mode."))
        .toBeAbsent();

      yield* TestClock.adjust("1 second");
      yield* play
        .expect(Locator.text("Select a base branch before sending in New worktree mode."))
        .toBeAbsent();
      assert.deepStrictEqual(
        server.commands.launches.map((input) => input.workspaceStrategy),
        [{ type: "worktree", baseRef: "main", startFromOrigin: true }],
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/new",
          primary: {
            sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
            serverConfig: {
              settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
            },
            answers: flakyRefs(1),
          },
        }),
      ),
    ),
);

it.effect(
  "a first New worktree send stops waiting for refs that never load after 5 seconds, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedNewThreadView, workspaceProps);
      const missingBase = Locator.text("Select a base branch before sending in New worktree mode.");
      yield* play.expect(workspaceShows("New worktree")).toExist();
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
      yield* TestClock.adjust("4 seconds");
      yield* play.expect(missingBase).toBeAbsent();
      yield* TestClock.adjust("1 second");
      yield* play.expect(missingBase).toExist();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/new",
          primary: {
            sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
            serverConfig: {
              settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
            },
            answers: flakyRefs(Number.POSITIVE_INFINITY),
          },
        }),
      ),
    ),
);

const workspaceProps = {
  projects: [
    {
      id: ProjectId.make("proj-1"),
      environmentId: PRIMARY_ENVIRONMENT_ID,
      title: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  modelOptions,
  primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
};
const workspaceShows = (label: string) =>
  Locator.inside(HtmlLocator.role("button", { name: "Workspace" }), Locator.text(label));

it.effect(
  "a new thread starts in Settings → New thread mode and follows a changed default until a workspace is picked, as apps/web (#65766)",
  () =>
    Effect.gen(function* () {
      const { host } = (yield* PlayServers).primary;
      const setDefault = (defaultThreadEnvMode: "local" | "worktree") => {
        const settings = { ...host.serverConfig.settings, defaultThreadEnvMode };
        host.serverConfig = { ...host.serverConfig, settings };
        host.pushServerConfig({ version: 1, type: "settingsUpdated", payload: { settings } });
      };
      const play = yield* HtmlPlay.make(HostedNewThreadView, workspaceProps);
      yield* play.expect(workspaceShows("New worktree")).toExist();
      setDefault("local");
      yield* play.expect(workspaceShows("Current checkout")).toExist();
      // A workspace the user picks stays put.
      yield* play.click(HtmlLocator.role("button", { name: "Workspace" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Current checkout" }));
      setDefault("worktree");
      yield* play.expect(workspaceShows("Current checkout")).toExist();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/new",
          primary: {
            sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
            serverConfig: {
              settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
            },
          },
        }),
      ),
    ),
);

it.effect("a new thread starts in the workspace the project's t3.json names, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedNewThreadView, workspaceProps);
    yield* play.expect(workspaceShows("New worktree")).toExist();
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/new",
        primary: {
          sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
          workspace: { files: { "t3.json": JSON.stringify({ defaultThreadEnvMode: "worktree" }) } },
        },
      }),
    ),
  ),
);

it.effect("new thread starts one worktree thread per chosen model and opens the first", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      modelOptions,
      primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
    });
    yield* play.expect(Locator.text("What should we build in", { exact: false })).toExist();

    // Shift-picking a second model in the picker starts the prompt on both, as in apps/web.
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.type(HtmlLocator.label("Search models"), "show");
    yield* play.keydown(HtmlLocator.label("Search models"), "Enter", { shift: true });
    yield* play.expect(HtmlLocator.role("button", { name: "GPT-5, Showcase" })).toExist();
    yield* play.keydown(HtmlLocator.label("Search models"), "Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Supervised" }));
    yield* play.mounted(MountPromptEditor, edited("Ship the composer"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship the composer"));

    assert.deepStrictEqual(
      server.commands.launches.map((input) => [
        input.modelSelection.model,
        input.workspaceStrategy?.type,
      ]),
      [
        ["gpt-5", "worktree"],
        ["showcase", "worktree"],
      ],
    );
    assert.strictEqual(server.commands.launches[0]?.runtimeMode, "approval-required");
    assert.strictEqual(server.commands.launches[0]?.initialMessage?.text, "Ship the composer");
    const router = yield* Router.Router;
    assert.strictEqual(router.location().url, `/local/${server.commands.launches[0]?.threadId}`);
  }).pipe(
    Effect.provide(
      composerApp({ url: "/new", primary: { sourceControl: { vcs: CLEAN_MAIN_CHECKOUT } } }),
    ),
  ),
);

it.effect(
  "the new-thread project picker highlights with the arrow keys and picks on Enter, as apps/web",
  () =>
    Effect.gen(function* () {
      const project = (id: string, title: string) => ({
        id: ProjectId.make(id),
        environmentId: PRIMARY_ENVIRONMENT_ID,
        title,
        workspaceRoot: `/workspace/${title}`,
        defaultProvider: ProviderInstanceId.make("devReplay"),
        defaultModel: "showcase",
      });
      const play = yield* HtmlPlay.make(HostedNewThreadView, {
        projects: [project("proj-1", "codething-mvp"), project("proj-2", "docs-site")],
        modelOptions,
        primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
      });
      const highlighted = (name: string) =>
        Locator.inside(Locator.attr("data-highlighted"), HtmlLocator.role("option", { name }));
      yield* play.click(Locator.attr("data-draft-project-trigger"));
      const search = HtmlLocator.label("Search projects");
      yield* play.expect(highlighted("codething-mvp")).toExist();
      yield* play.keydown(search, "ArrowDown");
      yield* play.expect(highlighted("docs-site")).toExist();
      yield* play.expect(highlighted("codething-mvp")).toBeAbsent();
      yield* play.keydown(search, "ArrowUp");
      yield* play.keydown(search, "ArrowUp");
      yield* play
        .expect(
          Locator.inside(
            Locator.attr("data-highlighted"),
            Locator.text("Add project", { exact: false }),
          ),
        )
        .toExist();
      yield* play.keydown(search, "ArrowUp");
      yield* play.keydown(search, "Enter");
      yield* play.expect(search).toBeAbsent();
      yield* play.expect(HtmlLocator.role("heading", { name: /docs-site/ })).toExist();
    }).pipe(Effect.provide(composerApp({ url: "/new" }))),
);

it.effect("a file dropped anywhere on a new thread's canvas attaches to its composer", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      modelOptions,
      primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
    });
    const headline = HtmlLocator.role("heading", { name: /What should we build in/ });
    yield* play.expect(headline).toExist();
    yield* play.drop(headline, {
      files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
    });
    // The prompt holds the draft's text until its editor loads, which a Play never mounts.
    yield* play.expect(Locator.text("[notes.txt](t3-context:", { exact: false })).toExist();
  }).pipe(Effect.provide(composerApp({ url: "/new" }))),
);

it.effect(
  "closes the highlighted slash command's description tooltip when a modal opens over the menu [#46593]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const tooltip = Locator.attr("data-slot", "tooltip-popup");
      yield* play.mounted(MountPromptEditor, edited("/mo"));
      yield* play.expect(HtmlLocator.role("option", { name: /\/model/ })).toExist();
      yield* play.expect(tooltip).toBeAbsent();

      // The measurement finds the description cut off, so its tooltip shows.
      yield* play.mounted(TrackHighlightedDescription, {
        _tag: "MeasuredDescription",
        truncated: true,
      });
      yield* play.expect(tooltip).toHaveText("Switch response model for this thread");

      // A modal makes the menu inert; the tooltip sits in the top layer and must close itself.
      yield* play.mounted(TrackHighlightedDescription, { _tag: "DismissedDescription" });
      yield* play.expect(tooltip).toBeAbsent();
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the slash command's description tooltip closes when the pointer leaves its row [#47615]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const tooltip = Locator.attr("data-slot", "tooltip-popup");
      yield* play.mounted(MountPromptEditor, edited("/mo"));
      yield* play.mounted(TrackHighlightedDescription, {
        _tag: "MeasuredDescription",
        truncated: true,
      });
      yield* play.expect(tooltip).toHaveText("Switch response model for this thread");

      // The row's mount reports the pointer leaving it, then coming back.
      yield* play.mounted(TrackHighlightedDescription, { _tag: "DismissedDescription" });
      yield* play.expect(tooltip).toBeAbsent();
      yield* play.mounted(TrackHighlightedDescription, { _tag: "RestoredDescription" });
      yield* play.expect(tooltip).toHaveText("Switch response model for this thread");
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the suggestion menu keeps a row the pointer lands on where it is, and scrolls to keyed rows [#49079]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/"));
      yield* play.expectMount(TrackHighlightedDescription({ hovered: false }));

      const row = (name: RegExp) => HtmlLocator.role("option", { name });
      yield* play.fire(row(/^\/btw/), "pointerenter");
      yield* play.expect(row(/^\/btw/)).toHaveAttribute("aria-selected", "true");
      yield* play.expectMount(TrackHighlightedDescription({ hovered: true }));

      yield* play.keydown(HtmlLocator.label("Message"), "ArrowDown");
      yield* play.expect(row(/^\/clear/)).toHaveAttribute("aria-selected", "true");
      yield* play.expectMount(TrackHighlightedDescription({ hovered: false }));
    }).pipe(Effect.provide(playComposer())),
);

it.effect("modified arrows reach the editor while composer suggestions are open [#49197]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const prompt = HtmlLocator.label("Message");
    const row = (name: RegExp) => HtmlLocator.role("option", { name });
    yield* play.mounted(MountPromptEditor, edited("/"));
    yield* play.expect(row(/^\/model/)).toHaveAttribute("aria-selected", "true");
    for (const modifier of [{ ctrl: true }, { alt: true }, { meta: true }]) {
      yield* play.keydown(prompt, "ArrowDown", modifier);
      yield* play.expectIgnored();
      yield* play.expect(row(/^\/model/)).toHaveAttribute("aria-selected", "true");
    }
    yield* play.keydown(prompt, "ArrowDown");
    yield* play.expect(row(/^\/wrapped/)).toHaveAttribute("aria-selected", "true");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("says so when a pasted image has not arrived yet [#47834]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, { _tag: "PastedUnreadyImage" });
    yield* play
      .expect(
        Locator.text("The pasted image has not finished copying. Paste again in a moment.", {
          exact: false,
        }),
      )
      .toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a citation comment hides its mic until a voice destination is chosen, as apps/web", () =>
  Effect.gen(function* () {
    // Opening Voice settings from the comment would drop it, so apps/web offers no setup there.
    yield* expectCommentMic(false);
    yield* expectCommentMic(true);
  }),
);

it.effect("Stop takes Send's place while a turn runs, and waits until the stop lands", () =>
  Effect.gen(function* () {
    const running = { ...threadComposerProps, isRunning: true };
    const play = yield* HtmlPlay.make(HostedComposer, running);
    const stop = HtmlLocator.role("button", { name: "Stop generation" });
    const stopping = HtmlLocator.role("button", { name: "Stopping" });
    yield* play.expect(HtmlLocator.role("button", { name: "Steer message" })).toBeAbsent();
    // apps/web: Escape stops the turn, which the tooltip names.
    yield* play.focus(stop);
    yield* play.expect(Locator.attr("data-slot", "tooltip-popup")).toHaveText("Interrupt (Esc)");

    yield* play.click(stop);
    yield* play.expect(stopping).toHaveAttribute("disabled", "");
    // apps/web re-enables a stop that has not landed after 10 s.
    yield* TestClock.adjust("10 seconds");
    yield* play.expect(stop).toExist();

    play.root.setProps({ ...running, isRunning: false });
    yield* play.expect(stop).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a double click on Steer keeps the turn running and a separate press on Stop ends it, as apps/web (#69333)",
  () =>
    Effect.gen(function* () {
      const running = { ...threadComposerProps, isRunning: true };
      const play = yield* HtmlPlay.make(HostedComposer, running);
      const stop = HtmlLocator.role("button", { name: "Stop generation" });
      const stopping = HtmlLocator.role("button", { name: "Stopping" });
      const press = (pointerType: "mouse" | "pen" | "touch", x: number) => ({
        button: 0,
        x,
        y: 16,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
        pointerId: 1,
        pointerType,
        clickCount: 1,
      });
      const steer = function* (pointerType: "mouse" | "pen" | "touch") {
        yield* play.mounted(MountPromptEditor, edited("Also check the tests"));
        yield* play.fire(
          HtmlLocator.role("button", { name: "Steer message" }),
          "click",
          press(pointerType, 4),
        );
        yield* play.expect(stop).toExist();
      };

      // Stop took Steer's place, so the double click's second half lands on it.
      yield* steer("mouse");
      yield* play.fire(stop, "click", { ...press("mouse", 4), clickCount: 2 });
      yield* play.expect(stop).toExist();
      // Aimed at Stop from elsewhere on the button, still inside the guard's time limit.
      yield* play.fire(stop, "click", press("mouse", 28));
      yield* play.expect(stopping).toExist();
      yield* TestClock.adjust("10 seconds");

      // Another input, or the same one after the time limit, was aimed at Stop.
      yield* steer("pen");
      yield* play.fire(stop, "click", press("pen", 4));
      yield* play.expect(stop).toExist();
      yield* play.fire(stop, "click", press("touch", 4));
      yield* play.expect(stopping).toExist();
      yield* TestClock.adjust("10 seconds");
      yield* steer("pen");
      yield* TestClock.adjust("500 millis");
      yield* play.fire(stop, "click", press("pen", 4));
      yield* play.expect(stopping).toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("holding Command while a turn runs flips Send to Queue, and its click queues", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, isRunning: true });
    yield* play.mounted(MountPromptEditor, edited("Also check the tests"));
    yield* play.expect(HtmlLocator.role("button", { name: "Steer message" })).toExist();

    const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");
    yield* play.press(mac ? "Meta" : "Control", mac ? { meta: true } : { ctrl: true });
    yield* play.expect(HtmlLocator.role("button", { name: "Queue message" })).toExist();

    // A click does what the button says: the message waits for the turn instead of steering it.
    yield* play.click(HtmlLocator.role("button", { name: "Queue message" }));
    yield* expectDraft(play, "");
    const sent = yield* sentMessages;
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(sent[0]?.dispatchMode, { type: "queue_after_active" });
    assert.isUndefined(sent[0]?.deliveryIntent);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a message names how it meets a running turn on the wire, as apps/web", () =>
  Effect.gen(function* () {
    // The host reads a missing intent as a plain start, so an automatic send says "auto".
    const idle = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* idle.mounted(MountPromptEditor, edited("Run the tests"));
    yield* idle.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(idle, "");

    const running = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      isRunning: true,
    });
    yield* running.mounted(MountPromptEditor, edited("Also check the lint"));
    yield* running.click(HtmlLocator.role("button", { name: "Steer message" }));
    yield* expectDraft(running, "");

    // The /compact a stale session runs first is automatic too; the message queues behind it.
    const stale = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      compactBeforeSendTokens: 120_000,
    });
    yield* stale.mounted(MountPromptEditor, edited("Pick up where we left off"));
    yield* stale.click(HtmlLocator.role("button", { name: "Compact and send" }));
    yield* expectDraft(stale, "");

    // A fresh session queues behind the running turn instead of steering it.
    const fresh = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, isRunning: true });
    yield* fresh.mounted(MountPromptEditor, edited("/clear"));
    yield* fresh.click(HtmlLocator.role("button", { name: "Steer message" }));
    yield* expectDraft(fresh, "");
    yield* fresh.mounted(MountPromptEditor, edited("Start over"));
    yield* fresh.click(HtmlLocator.role("button", { name: "Steer message" }));
    yield* expectDraft(fresh, "");

    // A fresh session has no old history to compact, so it sends without the /compact first.
    const freshStale = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      compactBeforeSendTokens: 120_000,
    });
    yield* freshStale.mounted(MountPromptEditor, edited("/clear"));
    yield* freshStale.click(HtmlLocator.role("button", { name: "Compact and send" }));
    yield* expectDraft(freshStale, "");
    yield* freshStale.mounted(MountPromptEditor, edited("New plan"));
    yield* freshStale.click(HtmlLocator.role("button", { name: "Compact and send" }));
    yield* expectDraft(freshStale, "");

    const sent = yield* sentMessages;
    assert.deepStrictEqual(
      sent.map((message) => [message.text, message.deliveryIntent, message.dispatchMode.type]),
      [
        ["Run the tests", "auto", "start_immediately"],
        ["Also check the lint", "steer", "start_immediately"],
        ["/compact", "auto", "start_immediately"],
        ["Pick up where we left off", undefined, "queue_after_active"],
        ["Start over", undefined, "queue_after_active"],
        ["New plan", "auto", "start_immediately"],
      ],
    );
    assert.isTrue(sent.at(-2)?.freshContext);
    assert.isTrue(sent.at(-1)?.freshContext);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("an offered prompt suggestion shows a Tab key that a tap puts in the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    // The placeholder is hidden from screen readers, its Tab key with it.
    const use = Locator.text("⇥ Tab", { exact: false });
    yield* play.expect(Locator.text("Run the tests", { exact: false })).toExist();
    // A mouse click on the hint is aimed at the editor: it focuses the prompt and keeps the offer.
    yield* play.click(use);
    yield* play.expect(HtmlLocator.label("Message")).toBeFocused();
    yield* play.expect(use).toExist();
    yield* play.fire(use, "click", { pointerType: "touch" });
    yield* play.expect(use).toBeAbsent();
    yield* play.expect(Locator.text("Run the tests", { exact: false })).toExist();
  }).pipe(Effect.provide(playComposer({ threads: { suggestion: "Run the tests" } }))),
);

it.effect(
  "an RTL prompt suggestion follows its own direction, its Tab key stays LTR [#50598]",
  () =>
    Effect.gen(function* () {
      const desktop = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* desktop
        .expect(Locator.text("הרץ את הבדיקות", { exact: false }))
        .toHaveAttribute("dir", "auto");
      yield* desktop.expect(Locator.text("⇥ Tab", { exact: false })).toHaveAttribute("dir", "ltr");
      yield* TestMediaQueries.set("(width < 40rem)", true);
      const phone = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* phone
        .expect(
          Locator.inside(
            HtmlLocator.role("button", { name: "Expand composer" }),
            Locator.text("הרץ את הבדיקות", { exact: false }),
          ),
        )
        .toHaveAttribute("dir", "auto");
    }).pipe(
      Effect.provide(
        Layer.merge(
          playComposer({ threads: { suggestion: "הרץ את הבדיקות" } }),
          TestMediaQueries.layer,
        ),
      ),
    ),
);

it.effect("Right Arrow puts an offered suggestion in the prompt, unless modified [#49818]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const prompt = HtmlLocator.label("Message");
    const use = Locator.text("⇥ Tab", { exact: false });
    yield* play.expect(use).toExist();
    for (const modifier of [{ shift: true }, { alt: true }, { ctrl: true }, { meta: true }]) {
      yield* play.keydown(prompt, "ArrowRight", modifier);
      yield* play.expectIgnored();
      yield* play.expect(use).toExist();
    }
    yield* play.keydown(prompt, "ArrowRight");
    yield* play.expect(use).toBeAbsent();
    yield* play.expect(Locator.text("Run the tests", { exact: false })).toExist();
  }).pipe(Effect.provide(playComposer({ threads: { suggestion: "Run the tests" } }))),
);

it.effect("Escape in an empty prompt sets the offered suggestion aside", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(Locator.text("Run the tests", { exact: false })).toExist();
    yield* play.keydown(HtmlLocator.label("Message"), "Escape");
    yield* play.expect(Locator.text("Run the tests", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(playComposer({ threads: { suggestion: "Run the tests" } }))),
);

it.effect(
  "a thread from another machine dropped on the composer reports when it can't be read",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const elsewhere = threadKey({
        environmentId: EnvironmentId.make("other-machine"),
        threadId: ThreadId.make("thread-9"),
      });
      yield* play.drop(Locator.attr("data-chat-composer-surface", "true"), {
        data: { [THREAD_DRAG_TYPE]: elsewhere },
      });
      yield* play
        .expect(Locator.text("Unable to read the dropped thread", { exact: false }))
        .toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a slash query the provider's finished workspace scan has no match for says so", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/@src"));
    yield* play.expect(Locator.text("No matching command.", { exact: false })).toExist();
    yield* play
      .expect(Locator.text("Searching workspace skills...", { exact: false }))
      .toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("thread notices from the parent show above the composer, as apps/web's", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      handoff: {
        state: "pending",
        handoffId: "handoff-1",
        machine: "nucbox",
        origin: "",
        error: null,
        canMove: true,
        canAdopt: false,
        busy: false,
      },
      branchMismatch: {
        key: "thread-1:main",
        threadBranch: "feature/x",
        currentBranch: "main",
        restoreDisabled: false,
        restoring: false,
        // apps/web shows it once a draft revealed it; this one already did.
        revealed: true,
      },
      runtimeMode: "full-access",
      runtimeModeDenials: {
        "full-access": {
          title: "Your organization does not allow Full access",
          fallback: "auto",
        },
      },
    });
    yield* play
      .expect(Locator.text("Moving to nucbox when this turn ends", { exact: false }))
      .toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Keep it here" })).toExist();
    yield* play.expect(Locator.text("Branch changed from feature/x", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^Switch to / })).toExist();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a provider with several backends lists each as a section that opens its models", () => {
  const fx = ProviderInstanceId.make("fx");
  const fxProvider = provider({
    instanceId: "fx",
    displayName: "fx",
    supportedRuntimeModes: [],
    subProviders: [{ name: "Bedrock" }, { name: "Vertex", unavailableReason: "Signed out." }],
    models: [
      { slug: "auto", name: "Auto", isCustom: false, capabilities: null },
      { slug: "opus", name: "Opus", subProvider: "Bedrock", isCustom: false, capabilities: null },
    ],
  });
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: fx,
      model: "auto",
      modelOptions: [
        { provider: fx, providerLabel: "fx", model: "auto", modelLabel: "Auto" },
        { provider: fx, providerLabel: "fx", model: "opus", modelLabel: "Opus" },
      ],
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Auto/ }));
    yield* play.expect(Locator.text("1 model", { exact: false })).toExist();
    yield* play.expect(Locator.text("Signed out.", { exact: false })).toExist();
    const opus = HtmlLocator.role("option", { name: "Opus, fx, Bedrock" });
    yield* play.expect(opus).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: /^Bedrock/ }));
    yield* play.expect(opus).toExist();
    // apps/web: the heading names the sub-provider, so the row doesn't repeat it.
    yield* play.expect(Locator.inside(opus, Locator.text("Bedrock"))).toBeAbsent();
    // Found by a search, the row names its sub-provider on a line of its own.
    yield* play.type(HtmlLocator.label("Search models"), "opus");
    yield* play.expect(Locator.inside(opus, Locator.text("Bedrock"))).toExist();
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: { serverConfig: { providers: [fxProvider] } },
      }),
    ),
  );
});

it.effect("a provider turned off in settings has no tab in the picker", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Showcase/ }));
    yield* play.expect(HtmlLocator.role("button", { name: "Replay (dev)" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^Codex/ })).toBeAbsent();
  }).pipe(Effect.provide(playComposerWithCodex({ enabled: false }))),
);

it.effect("/feedback asks for a Codex session first and keeps the draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Start a Codex thread first", { exact: false })).toExist();
    yield* play
      .expect(Locator.text("Send a message before you submit feedback.", { exact: false }))
      .toExist();
    assert.strictEqual(yield* editorValue, "/feedback");
    assert.lengthOf(yield* sentMessages, 0);
  }).pipe(Effect.provide(playComposer())),
);

it.effect("/feedback holds every send while its upload is on its way", () => {
  const uploaded = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    assert.strictEqual(yield* editorValue, "Ship it");
    assert.lengthOf(yield* sentMessages, 0);
    yield* Deferred.succeed(uploaded, undefined);
    yield* play.expect(Locator.text("Feedback sent to OpenAI", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      playComposer({
        shell: {
          threads: [
            thread({
              id: "thread-1",
              projectId: "proj-1",
              activeProviderThreadId: "codex-thread-1",
            }),
          ],
        },
        answers: {
          [WS_METHODS.providerUploadFeedback]: () =>
            Effect.as(Deferred.await(uploaded), { feedbackId: "feedback-1" }),
        },
      }),
    ),
  );
});

it.effect("files dropped on another thread's row join its draft on that thread's machine", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const api = yield* ComposerApi.ComposerApi;
    const row = HtmlLocator.role("button", { name: /^Try Effect UI/ });
    yield* play.expect(row).toExist();

    yield* play.drop(row, { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] });
    yield* play.expect(Locator.text("notes.txt", { exact: false })).toExist();
    const match = /^\/([^/]+)\/([^/]+)$/.exec(router.location().url);
    assert.isNotNull(match);
    const draft = yield* api.loadDraft(
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make(match![2]!) }),
    );
    const attachment = Option.getOrThrow(draft).attachments[0];
    assert.strictEqual(attachment?.name, "notes.txt");
    // As a file attached in the composer: a machine switch later knows where it is.
    assert.strictEqual(attachment?.environmentId, PRIMARY_ENVIRONMENT_ID);
  }).pipe(Effect.provide(Layer.merge(composerApp(), TestMediaQueries.layer))),
);

it.effect(
  "a dismissed provider notice stays dismissed for the session, in every composer, as apps/web",
  () =>
    Effect.gen(function* () {
      const notice = Locator.text("Codex is unauthenticated", { exact: false });
      const first = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* first.expect(notice).toExist();
      yield* first.click(HtmlLocator.role("button", { name: "Dismiss Codex provider error" }));
      yield* first.expect(notice).toBeAbsent();
      // Another composer reads the session's dismissals, not a copy of its own.
      const second = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        threadId: ThreadId.make("thread-2"),
      });
      yield* second.expect(HtmlLocator.label("Message")).toExist();
      yield* second.expect(notice).toBeAbsent();
    }).pipe(
      Effect.provide(
        playComposerWithCodex({ status: "error", auth: { status: "unauthenticated" } }),
      ),
    ),
);

it.effect(
  "a provider Welcome can set up opens Welcome for it on its computer, as apps/web [#49783]",
  () =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(Locator.text("Codex is not set up on Local", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Set up Codex" }));
      assert.strictEqual(router.location().url, "/welcome?setup=codex");
      assert.strictEqual(router.location().hash, `#agents:${PRIMARY_ENVIRONMENT_ID}`);
    }).pipe(
      Effect.provide(
        playComposerWithCodex({
          installed: false,
          status: "error",
          setup: { canInstall: true, canAuthenticate: true },
        }),
      ),
    ),
);

it.effect("a provider still on its first check offers no Welcome setup, as apps/web (#63541)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "Set up Codex" })).toBeAbsent();
  }).pipe(
    Effect.provide(
      // What a provider reports until its check finishes, as after saving its settings.
      playComposerWithCodex({
        installed: false,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex provider status has not been checked in this session yet.",
        setup: { canInstall: true, canAuthenticate: true },
      }),
    ),
  ),
);

it.effect(
  "a pull request panel's ask joins the draft after what is typed, citing its comment, as apps/web",
  () =>
    Effect.gen(function* () {
      const handoff = explainPullRequestHandoff({
        number: 142,
        title: "Fix the sidebar",
        url: "https://github.com/pingdotgg/t3code/pull/142",
        headBranch: "fix/sidebar",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("First:"));
      const inbox = yield* ReviewCommentInbox;
      yield* inbox.deliver(
        threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
        { _tag: "Handoff", handoff },
      );
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [sent] = yield* sentMessages;
      assert.isTrue(sent?.text.startsWith("First:\n\n"));
      assert.isTrue(sent?.text.endsWith("Explain this pull request."));
      assert.deepStrictEqual(
        sent?.context?.records.map((record) => record.contextId),
        [reviewCommentContextId(handoff.reviewComments[0]?.id ?? "")],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("`/side` opens the side chat it started in the thread's right panel, as apps/web", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const router = yield* Router.Router;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side what is this"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const fork = server.commands.log.find((command) => command.type === "thread.fork");
    assert.isDefined(fork);
    const sideChat = fork?.type === "thread.fork" ? fork.targetThreadId : null;
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "StartedSideChat"),
      [ComposerEvents.StartedSideChat({ threadId: sideChat! })],
    );
    // apps/web keeps the parent thread on screen; the side chat is a tab beside it.
    assert.strictEqual(router.location().url, "/threads/thread-1");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Mod+Enter sends and asks for the sidebar's next thread [#49032]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("Ship it"));
    yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
    yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
    assert.deepStrictEqual(
      (yield* sentMessages).map((message) => message.text),
      ["Ship it"],
    );
    assert.deepStrictEqual(
      play.root.emitted.filter(
        (event) => event._tag === "SentPrompt" || event._tag === "RequestedNextThread",
      ),
      [ComposerEvents.SentPrompt(), ComposerEvents.RequestedNextThread()],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "Mod+Enter in a thread with queued messages or background work sends and stays, as apps/web (#64115)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, owesWork: true });
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
      assert.deepStrictEqual(
        (yield* sentMessages).map((message) => message.text),
        ["Ship it"],
      );
      assert.deepStrictEqual(
        play.root.emitted.filter(
          (event) => event._tag === "SentPrompt" || event._tag === "RequestedNextThread",
        ),
        [ComposerEvents.SentPrompt()],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "Mod+Enter on a draft started during the turn sends it as the follow-up and stays, as apps/web (#64115)",
  () =>
    Effect.gen(function* () {
      const running = { ...threadComposerProps, isRunning: true };
      const play = yield* HtmlPlay.make(HostedComposer, running);
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      play.root.setProps({ ...running, isRunning: false });
      yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
      assert.deepStrictEqual(
        (yield* sentMessages).map((message) => message.text),
        ["Ship it"],
      );
      assert.deepStrictEqual(
        play.root.emitted.filter(
          (event) => event._tag === "SentPrompt" || event._tag === "RequestedNextThread",
        ),
        [ComposerEvents.SentPrompt()],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "Mod+Enter on a follow-up draft stays in its thread after its composer comes back, as apps/web (#64282)",
  () =>
    Effect.gen(function* () {
      // Typed while the turn ran, then the thread left the screen long enough to unmount.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const away = yield* HtmlPlay.make(HostedComposer, {
            ...threadComposerProps,
            isRunning: true,
          });
          yield* away.mounted(MountPromptEditor, edited("Ship it"));
          yield* TestClock.adjust("300 millis");
          yield* expectDraft(away, "Ship it");
        }),
      );
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
      assert.deepStrictEqual(
        (yield* sentMessages).map((message) => message.text),
        ["Ship it"],
      );
      assert.deepStrictEqual(
        play.root.emitted.filter(
          (event) => event._tag === "SentPrompt" || event._tag === "RequestedNextThread",
        ),
        [ComposerEvents.SentPrompt()],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a recalled prompt brings back the threads it linked, which go with the send", () => {
  const linked = threadContextRecord(
    { environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") },
    "Fix the build",
  );
  const recalled = `Compare with ${formatComposerContextReference(linked)}`;
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      promptHistory: [recalled, "Ship it"],
      promptHistoryMentions: [
        [{ threadId: ThreadId.make("thread-2"), title: "Fix the build" }],
        [],
      ],
    });
    const prompt = HtmlLocator.label("Message");
    yield* play.keydown(prompt, "ArrowUp");
    yield* play.keydown(prompt, "ArrowUp");
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const [sent] = yield* sentMessages;
    assert.strictEqual(sent?.text, recalled);
    assert.deepStrictEqual(sent?.context?.records, [linked]);
  }).pipe(Effect.provide(playComposer()));
});

it.effect("one ArrowUp loads at most one earlier page of prompt history", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      promptHistory: [],
      promptHistoryEarlier: "page-1",
    });
    yield* play.keydown(HtmlLocator.label("Message"), "ArrowUp");
    // An agent-started page holds no typed prompt, only a cursor further back.
    play.root.setProps({
      ...threadComposerProps,
      promptHistory: [],
      promptHistoryEarlier: "page-2",
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "RequestedEarlierPrompts"),
      [ComposerEvents.RequestedEarlierPrompts()],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a thread's prompt link asks before replacing its draft, and Replace draft places it",
  () =>
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      const key = threadKey({
        environmentId: PRIMARY_ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-1"),
      });
      yield* api.saveDraft(key, { text: "My notes", attachments: [] });
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play
        .expect(
          Locator.text("This thread already has a draft. Replace it with the linked prompt?", {
            exact: false,
          }),
        )
        .toExist();
      const router = yield* Router.Router;
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.strictEqual(Option.getOrThrow(yield* api.loadDraft(key)).text, "My notes");
      yield* play.click(HtmlLocator.role("button", { name: "Replace draft" }));
      yield* play.expect(Locator.text("Prompt added from a link", { exact: false })).toExist();
      yield* play
        .expect(Locator.inside(shownToast, Locator.text("Linked prompt ready", { exact: false })))
        .toBeAbsent();
      assert.strictEqual(Option.getOrThrow(yield* api.loadDraft(key)).text, "Review the diff");
    }).pipe(
      Effect.provide(
        Layer.merge(
          composerApp({ url: "/local/thread-1?prompt=Review%20the%20diff" }),
          TestMediaQueries.layer,
        ),
      ),
    ),
);

it.effect("a thread's linked prompt toast shows only while that thread is open, as apps/web", () =>
  Effect.gen(function* () {
    const api = yield* ComposerApi.ComposerApi;
    yield* api.saveDraft(
      threadKey({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
      { text: "My notes", attachments: [] },
    );
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const ready = Locator.inside(shownToast, Locator.text("Linked prompt ready", { exact: false }));
    yield* play.expect(ready).toExist();
    const router = yield* Router.Router;
    yield* router.push(
      threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-2") }),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Replace draft" })).toBeAbsent();
    yield* router.push(
      threadRoute({ environmentId: PRIMARY_ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") }),
    );
    yield* play.expect(HtmlLocator.role("button", { name: "Replace draft" })).toExist();
  }).pipe(
    Effect.provide(
      Layer.merge(
        composerApp({
          url: "/local/thread-1?prompt=Review%20the%20diff",
          primary: {
            shell: {
              threads: [
                thread({ id: "thread-1", projectId: "proj-1" }),
                thread({ id: "thread-2", projectId: "proj-1", title: "Other thread" }),
              ],
            },
          },
        }),
        TestMediaQueries.layer,
      ),
    ),
  ),
);

it.effect("a model picked in a thread's composer is the one a new draft starts on", () => {
  const mini = { slug: "gpt-5-mini", name: "GPT-5 mini", isCustom: false, capabilities: null };
  const withMini = [
    ...modelOptions,
    {
      provider: ProviderInstanceId.make("codex"),
      providerLabel: "Codex",
      model: "gpt-5-mini",
      modelLabel: "GPT-5 mini",
    },
  ];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      modelOptions: withMini,
    });
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.type(HtmlLocator.label("Search models"), "mini");
    yield* play.keydown(HtmlLocator.label("Search models"), "Enter");
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "SelectedModel"),
      [
        ComposerEvents.SelectedModel({
          provider: ProviderInstanceId.make("codex"),
          model: "gpt-5-mini",
        }),
      ],
    );
    const fresh = yield* HtmlPlay.make(HostedNewThreadView, {
      projects: [
        {
          id: ProjectId.make("proj-1"),
          environmentId: PRIMARY_ENVIRONMENT_ID,
          title: "codething-mvp",
          workspaceRoot: "/workspace/codething-mvp",
          defaultProvider: null,
          defaultModel: null,
        },
      ],
      modelOptions: withMini,
      primaryEnvironmentId: PRIMARY_ENVIRONMENT_ID,
    });
    yield* fresh.expect(Locator.text("What should we build in", { exact: false })).toExist();
    yield* fresh.mounted(MountPromptEditor, edited("Ship it"));
    yield* fresh.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
    yield* fresh.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
    assert.deepStrictEqual(
      (yield* PlayServers).primary.commands.launches.map((input) => input.modelSelection),
      [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-mini" }],
    );
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/new",
        primary: {
          sourceControl: { vcs: CLEAN_MAIN_CHECKOUT },
          serverConfig: {
            providers: [
              replay,
              provider({ ...CODEX_ENCODED, models: [...CODEX_ENCODED.models, mini] }),
            ],
          },
        },
      }),
    ),
  );
});

it.effect(
  "a fresh quote's comment opens at the quoted text, and at its chip once that text unloads",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const inbox = yield* PreviewComposerInbox;
      yield* inbox.deliverCitation(ThreadId.make("thread-1"), answerQuote);
      yield* play.mounted(MountPromptEditor, { _tag: "AnchoredCitation", start: 0 });
      const comment = HtmlLocator.label("Comment on selected text");
      const sourceAnchor = Locator.attr("id", /-source$/);
      yield* play.expect(sourceAnchor).toExist();
      yield* play.type(comment, "Why");
      // The timeline virtualizes rows: the editor stays open, with what was typed, over the chip.
      yield* play.mounted(TrackCitationSource, "Lost");
      yield* play.expect(sourceAnchor).toBeAbsent();
      yield* play.expect(comment).toHaveValue("Why");
    }).pipe(Effect.provide(playComposer())),
);

it.effect("an empty draft on a stopped thread resumes it instead of sending", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, canResume: true });
    yield* play.click(HtmlLocator.role("button", { name: "Resume thread" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "RequestedResume"),
      [ComposerEvents.RequestedResume()],
    );
    assert.lengthOf((yield* PlayServers).primary.commands.messages(), 0);
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "every send starts the thread back in the default mode, each time it is in plan mode",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const modeSets = () =>
        server.commands.log.filter((command) => command.type === "thread.interaction-mode.set")
          .length;
      const plan = { ...threadComposerProps, interactionMode: "plan" as const };
      const play = yield* HtmlPlay.make(HostedComposer, plan);
      // apps/web's persistThreadSettingsForNextTurn sends the default mode, then the thread keeps it.
      yield* play.mounted(MountPromptEditor, edited("plan it"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(modeSets(), 1);
      play.root.setProps({ ...plan, interactionMode: "default" });
      yield* play.mounted(MountPromptEditor, edited("carry on"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(modeSets(), 1);
      // An agent put the thread back in plan mode: the next send resets it again.
      play.root.setProps(plan);
      yield* play.mounted(MountPromptEditor, edited("and again"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(modeSets(), 2);
      assert.lengthOf(server.commands.messages(), 3);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "/reload-skills rescans the thread's folder so the skill menu is current, as apps/web (#68247)",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const fresh = () => server.settings.providerRefreshes.filter((input) => input.fresh === true);
      yield* play.mounted(MountPromptEditor, edited("/reload-skills"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.lengthOf(server.commands.messages(), 1);
      assert.deepStrictEqual(
        fresh().map(({ instanceId, cwd }) => ({ instanceId, cwd })),
        [{ instanceId: threadComposerProps.provider, cwd: threadComposerProps.cwd }],
      );
      yield* play.mounted(MountPromptEditor, edited("reload the skills please"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.lengthOf(fresh(), 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a pasted picture from a machine this browser cannot reach says why and stops holding the send",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(
        MountPromptEditor,
        pastedFrom("", [COPIED_SHOT], EnvironmentId.make("gone")),
      );
      yield* play
        .expect(Locator.text("Couldn't bring shot.png into this message", { exact: false }))
        .toExist();
      yield* play
        .expect(
          Locator.text(
            "The environment it came from is not reachable right now. Remove the chip or attach the file again.",
            { exact: false },
          ),
        )
        .toExist();
      yield* play.mounted(MountPromptEditor, edited(`${yield* editorValue} please`));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.lengthOf((yield* PlayServers).primary.commands.messages(), 1);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "/fork keeps the draft until the thread finds its reply, then forks there, as apps/web [#56335]",
  () =>
    Effect.gen(function* () {
      const forking = { ...threadComposerProps, fork: true };
      const play = yield* HtmlPlay.make(HostedComposer, forking);
      yield* play.mounted(MountPromptEditor, edited("/fork"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(yield* editorValue, "/fork");
      // A draft edited while history loaded is the user's now: it stays, and nothing forks.
      yield* play.mounted(MountPromptEditor, edited("/fork it"));
      play.root.setProps({ ...forking, request: consumeFork(1) });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "/fork it");
      yield* play.mounted(MountPromptEditor, edited("/fork"));
      play.root.setProps({ ...forking, request: consumeFork(2) });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, "");
      assert.deepStrictEqual(forkEvents(play), [
        ComposerEvents.RequestedFork({ expected: "/fork", rangeStart: 0, rangeEnd: 5 }),
        ComposerEvents.HandledRequest({ seq: 1 }),
        ComposerEvents.ConfirmedFork({
          sourceThreadId: ThreadId.make("thread-1"),
          runId: RunId.make("run-1"),
        }),
        ComposerEvents.HandledRequest({ seq: 2 }),
      ]);
      assert.lengthOf((yield* PlayServers).primary.commands.messages(), 0);
    }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "/fork with no reply to fork stays in the draft instead of sending, as apps/web [#56335]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, { ...threadComposerProps, fork: false });
      yield* play.mounted(MountPromptEditor, edited("/fork"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      assert.strictEqual(yield* editorValue, "/fork");
      assert.lengthOf((yield* PlayServers).primary.commands.messages(), 0);
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a side chat its message never reached is dropped, as apps/web", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side Why this way?"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    const fork = server.commands.log.find((command) => command.type === "thread.fork");
    const dropped = server.commands.log.find((command) => command.type === "thread.delete");
    assert.isDefined(fork);
    assert.isDefined(dropped);
    assert.deepStrictEqual(
      dropped?.type === "thread.delete"
        ? { threadId: dropped.threadId, onlyIfUnused: dropped.onlyIfUnused }
        : null,
      fork?.type === "thread.fork" ? { threadId: fork.targetThreadId, onlyIfUnused: true } : null,
    );
    assert.isFalse(play.root.emitted.some((event) => event._tag === "StartedSideChat"));
  }).pipe(
    Effect.provide(
      playComposer({
        commands: {
          decide: (command) =>
            // Turned down before commit, as an over-long message is: never applied.
            command.type === "message.dispatch"
              ? Effect.fail(refusal(command, "Message exceeds the limit.", "rejected"))
              : Effect.void,
        },
      }),
    ),
  ),
);

it.effect("a /feedback upload that fails keeps its reason for the banner", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/feedback"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.click(
      HtmlLocator.role("button", { name: "Show details: Could not send feedback to OpenAI" }),
    );
    yield* play
      .expect(Locator.text("Failed to upload feedback for thread thread-1.", { exact: false }))
      .toExist();
  }).pipe(
    Effect.provide(
      playComposer({
        shell: {
          threads: [
            thread({
              id: "thread-1",
              projectId: "proj-1",
              activeProviderThreadId: "codex-thread-1",
            }),
          ],
        },
        answers: {
          [WS_METHODS.providerUploadFeedback]: () =>
            Effect.fail(new ProviderUploadFeedbackError({ threadId: ThreadId.make("thread-1") })),
        },
      }),
    ),
  ),
);

it.effect(
  "a message queued behind a turn shows as saving while it dispatches, and a failure rolls it back",
  () => {
    const refused = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
      });
      yield* play.mounted(MountPromptEditor, edited("Then the docs"));
      // Mod-click on Steer queues the message behind the running turn instead.
      yield* play.fire(HtmlLocator.role("button", { name: "Steer message" }), "click", {
        meta: true,
        ctrl: false,
      });
      assert.deepStrictEqual(yield* queuedRows, [{ text: "Then the docs", held: false }]);
      yield* Deferred.succeed(refused, undefined);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(yield* queuedRows, []);
    }).pipe(
      Effect.provide(
        playComposer({
          commands: {
            decide: (command) =>
              Deferred.await(refused).pipe(
                Effect.andThen(Effect.fail(refusal(command, "offline", "dispatch"))),
              ),
          },
        }),
      ),
    );
  },
);

const forksOf = Effect.map(PlayServers, (servers) =>
  servers.primary.commands.log.flatMap((command) =>
    command.type === "thread.fork" ? [command] : [],
  ),
);
const sendsOf = Effect.map(PlayServers, (servers) => servers.primary.commands.messages());
const reconnect = TestClock.adjust("10 seconds");

it.effect("a side chat fork whose reply a reconnect lost is resent once with the same ids", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side what is this"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* reconnect;
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    const forks = yield* forksOf;
    assert.lengthOf(forks, 2);
    assert.deepStrictEqual(forks[1], forks[0]);
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "StartedSideChat"),
      [ComposerEvents.StartedSideChat({ threadId: forks[0]!.targetThreadId })],
    );
  }).pipe(
    Effect.provide(
      playComposer({
        commands: {
          drops: (command, attempt) =>
            command.type === "thread.fork" && attempt === 1 ? "reply" : undefined,
        },
      }),
    ),
  ),
);

const sideQuestion = "/side Why did the build fail?";
const sideChatSends = Effect.map(PlayServers, (servers) =>
  servers.primary.commands
    .messages()
    .filter((message) => message.text === "Why did the build fail?")
    .map((message) => message.threadId),
);

it.effect(
  "a side chat question whose reply was lost is not resent; sending it again opens the side chat it reached [#59558]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited(sideQuestion));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* reconnect;
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.strictEqual(yield* editorValue, sideQuestion);
      assert.lengthOf(yield* sideChatSends, 1);

      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const [fork] = yield* forksOf;
      assert.lengthOf(yield* forksOf, 1);
      assert.deepStrictEqual(yield* sideChatSends, [fork!.targetThreadId]);
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "StartedSideChat"),
        [ComposerEvents.StartedSideChat({ threadId: fork!.targetThreadId })],
      );
    }).pipe(
      Effect.provide(
        playComposer({
          commands: {
            drops: (command, attempt) =>
              command.type === "message.dispatch" && attempt === 1 ? "reply" : undefined,
          },
        }),
      ),
    ),
);

it.effect(
  "a side chat question that may not have landed keeps its draft and asks before starting another [#59558]",
  () => {
    let sentOnce = false;
    return Effect.gen(function* () {
      const forget = HtmlLocator.role("button", { name: "Confirm" });
      const keep = HtmlLocator.role("button", { name: "Cancel" });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited(sideQuestion));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* reconnect;
      yield* play.expect(HtmlLocator.label("Message")).toExist();

      // The server never got it, but nothing here can tell: sending again only asks.
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(Locator.text("Forget this send attempt?", { exact: false })).toExist();
      yield* play
        .expect(
          Locator.text(
            "Delivery is unconfirmed. The original message may still arrive.\n\nYour draft will stay here. If you forget this attempt, sending again starts a separate side chat.",
            { exact: false },
          ),
        )
        .toExist();
      assert.strictEqual(yield* editorValue, sideQuestion);
      yield* play.click(keep);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(Locator.text("Forget this send attempt?", { exact: false })).toExist();
      assert.lengthOf(yield* forksOf, 1);
      assert.lengthOf(yield* sideChatSends, 0);

      // Forgotten, the same question starts a side chat of its own.
      yield* play.click(forget);
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const forks = yield* forksOf;
      assert.lengthOf(forks, 2);
      assert.notStrictEqual(forks[1]!.targetThreadId, forks[0]!.targetThreadId);
      assert.deepStrictEqual(yield* sideChatSends, [forks[1]!.targetThreadId]);
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "StartedSideChat"),
        [ComposerEvents.StartedSideChat({ threadId: forks[1]!.targetThreadId })],
      );
    }).pipe(
      Effect.provide(
        playComposer({
          commands: {
            drops: (command) => {
              if (command.type !== "message.dispatch" || sentOnce) return undefined;
              sentOnce = true;
              return "request";
            },
          },
        }),
      ),
    );
  },
);

// thread-1 mid-turn: the server steers a message into a running turn, and queues one behind a turn
// that is still starting.
const busyThread = (status: "running" | "starting") => ({
  timelines: {
    "thread-1": {
      projection: Timeline.projection("thread-1", {
        runs: [Timeline.run("thread-1", "run-1", 1, status, "msg-user", { completedAt: null })],
        messages: [Timeline.userMessage("thread-1", "msg-user", "run-1", "Add a clamp helper")],
      }),
    },
  },
});

it.effect(
  "a message the server queued does not hold the next send while its reply is late, as apps/web (#67009)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
      });
      const steer = HtmlLocator.role("button", { name: "Steer message" });
      yield* play.mounted(MountPromptEditor, edited("Then write the tests"));
      yield* play.click(steer);
      yield* expectDraft(play, "");
      yield* play.mounted(MountPromptEditor, edited("And the docs"));
      yield* play.click(steer);
      assert.deepStrictEqual(
        (yield* sendsOf).map((send) => send.text),
        ["Then write the tests", "And the docs"],
      );
    }).pipe(
      Effect.provide(
        playComposer({
          threads: busyThread("starting"),
          commands: {
            lateReply: (command) =>
              command.type === "message.dispatch" && command.text === "Then write the tests",
          },
        }),
      ),
    ),
);

it.effect(
  "a steer the thread shows recorded does not hold the next send while its reply is late, as apps/web (#67022)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        isRunning: true,
      });
      const steer = HtmlLocator.role("button", { name: "Steer message" });
      yield* play.mounted(MountPromptEditor, edited("Use the new API"));
      yield* play.click(steer);
      yield* expectDraft(play, "");
      yield* play.mounted(MountPromptEditor, edited("And keep the old one"));
      yield* play.click(steer);
      // The thread's state is checked only once a reply is a second late.
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(
        (yield* sendsOf).map((send) => send.text),
        ["Use the new API", "And keep the old one"],
      );
    }).pipe(
      Effect.provide(
        playComposer({
          threads: busyThread("running"),
          commands: {
            lateReply: (command) =>
              command.type === "message.dispatch" && command.text === "Use the new API",
          },
        }),
      ),
    ),
);

it.effect.each([
  { case: "twice, then answered", lost: 2, sends: 3, delivered: true },
  { case: "every time", lost: Infinity, sends: 3, delivered: false },
])(
  "an ordinary send whose reply was lost $case is resent twice at most, as apps/web",
  ({ lost, sends, delivered }) =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("Ship it"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      for (let round = 0; round < 4; round++) yield* reconnect;
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      const sent = yield* sendsOf;
      assert.lengthOf(sent, sends);
      assert.strictEqual(new Set(sent.map((send) => send.commandId)).size, 1);
      // A send that never got its answer comes back to the draft and says why.
      assert.strictEqual(yield* editorValue, delivered ? "" : "Ship it");
      if (!delivered) {
        yield* play
          .expect(
            Locator.text("The connection to Local was lost before it answered.", { exact: false }),
          )
          .toExist();
      }
    }).pipe(
      Effect.provide(
        playComposer({
          commands: {
            drops: (command, attempt) =>
              command.type === "message.dispatch" && attempt <= lost ? "reply" : undefined,
          },
        }),
      ),
    ),
);

it.effect("starting a side chat again after its fork was lost reuses that fork's ids", () => {
  let losing = true;
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/side what is this"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    for (let round = 0; round < 3; round++) yield* reconnect;
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    assert.isFalse(play.root.emitted.some((event) => event._tag === "StartedSideChat"));
    losing = false;
    yield* play.mounted(MountPromptEditor, edited("/side what is this"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* reconnect;
    const forks = yield* forksOf;
    assert.isAbove(forks.length, 1);
    assert.strictEqual(new Set(forks.map((fork) => fork.commandId)).size, 1);
    assert.strictEqual(new Set(forks.map((fork) => fork.targetThreadId)).size, 1);
    assert.isTrue(play.root.emitted.some((event) => event._tag === "StartedSideChat"));
  }).pipe(
    Effect.provide(
      playComposer({
        commands: {
          drops: (command) => (losing && command.type === "thread.fork" ? "reply" : undefined),
        },
      }),
    ),
  );
});

it.effect("a side chat started again after a reload reuses the fork it lost [#47803]", () =>
  Effect.gen(function* () {
    const lost = yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/side what is this"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      for (let round = 0; round < 3; round++) yield* reconnect;
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      return { forks: yield* forksOf, tab: yield* storedInTab };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        playComposer({
          commands: { drops: (command) => (command.type === "thread.fork" ? "reply" : undefined) },
        }),
      ),
    );
    // Only the tab's session storage remembers the fork the reload lost track of.
    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/side what is this"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* reconnect;
      const [fork] = yield* forksOf;
      assert.deepStrictEqual(
        fork === undefined ? null : { commandId: fork.commandId, target: fork.targetThreadId },
        { commandId: lost.forks[0]!.commandId, target: lost.forks[0]!.targetThreadId },
      );
      assert.isTrue(play.root.emitted.some((event) => event._tag === "StartedSideChat"));
      assert.deepStrictEqual((yield* storedInTab).session, {});
    }).pipe(
      Effect.scoped,
      Effect.provide(composerApp({ url: "/threads/thread-1", storage: lost.tab })),
    );
  }),
);

it.effect(
  "a code block's language button opens apps/web's language picker, which searches by alias and sets the picked language",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("```ts\nconst a = 1;\n```"));
      const press = {
        _tag: "PressedCodeLanguage",
        anchorId: "composer-code-language-1",
        language: "ts",
      } as const;
      yield* play.mounted(MountPromptEditor, press);
      const search = HtmlLocator.label("Search languages");
      yield* play.expect(search).toExist();
      // The block's own language is the one checked; picking it again changes nothing.
      yield* play.click(HtmlLocator.role("option", { name: "TypeScript" }));
      yield* play.expect(search).toBeAbsent();
      assert.isNull(yield* editorCodeLanguage);

      yield* play.mounted(MountPromptEditor, press);
      yield* play.type(search, "py");
      yield* play.expect(HtmlLocator.role("option", { name: "TypeScript" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("option", { name: "Python" }));
      yield* play.expect(search).toBeAbsent();
      assert.deepStrictEqual(yield* editorCodeLanguage, {
        seq: 1,
        anchorId: "composer-code-language-1",
        language: "python",
      });

      // An unknown language is listed first, and a query no language matches says so.
      yield* play.mounted(MountPromptEditor, { ...press, language: "nim" });
      yield* play.expect(HtmlLocator.role("option", { name: "nim" })).toExist();
      yield* play.type(search, "zzz");
      yield* play.expect(Locator.text("No matching languages.", { exact: false })).toExist();
    }).pipe(Effect.provide(playComposer())),
);

const chatGptConnection = composerApp({
  url: "/threads/thread-1",
  primary: {
    serverConfig: {
      providers: [
        replay,
        provider({
          ...CODEX_ENCODED,
          auth: { status: "authenticated", subscriptionSharing: true },
          runtimePaths: { homePath: "/home/me/.codex", shadowHomePath: null },
        }),
      ],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
          },
        },
      },
    },
  },
});

it.effect(
  "a thread on a ChatGPT connection points to its provider page, and a dismissal hides it for 14 days, as apps/web (#67562)",
  () =>
    Effect.gen(function* () {
      const router = yield* Router.Router;
      const notice = Locator.text("Switch to Codex CLI");
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(notice).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^Switch$/ }));
      const url = new URL(router.location().url, "http://localhost");
      assert.strictEqual(url.pathname, "/settings/providers");
      assert.strictEqual(url.searchParams.get("instanceId"), "codex");

      yield* play.click(HtmlLocator.role("button", { name: "Dismiss Codex CLI notice" }));
      yield* play.expect(notice).toBeAbsent();
      // Under apps/web's key, so both apps keep the same dismissal.
      const stored = Reflect.get(globalThis, "window")?.localStorage.getItem(
        "t3code:codex-cli-notice-dismissals",
      );
      const hiddenUntil = (yield* Clock.currentTimeMillis) + 14 * 24 * 60 * 60 * 1000;
      assert.strictEqual(stored, `{"${PRIMARY_ENVIRONMENT_ID}:codex":${hiddenUntil}}`);
      const other = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        threadId: ThreadId.make("thread-2"),
      });
      yield* other.expect(HtmlLocator.label("Message")).toExist();
      yield* other.expect(notice).toBeAbsent();
    }).pipe(Effect.provide(chatGptConnection)),
);

it.effect("the Codex CLI notice waits while an approval does, as apps/web (#67562)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      awaitsApproval: true,
    });
    yield* play.expect(HtmlLocator.label("Message")).toExist();
    yield* play.expect(Locator.text("Switch to Codex CLI")).toBeAbsent();
  }).pipe(Effect.provide(chatGptConnection)),
);
