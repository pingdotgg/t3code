import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AppNoDeps } from "../src/components/App.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { AppRoute } from "../src/routes.ts";
import { edited, editorValue } from "../testkit/ComposerHost.ts";
import { thread } from "../testkit/FakeServer.ts";
import { refusal } from "../testkit/server/Commands.ts";
import * as Timeline from "../testkit/fixtures/Timeline.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { CODEX_ENCODED, provider, replay } from "../testkit/fixtures/ServerData.ts";
import { type PlayAppOptions, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";
import { showWholeLists } from "../testkit/Viewport.ts";
import { storedInTab } from "../testkit/FakeBrowser.ts";

const THREAD = "thread-1";
const { thread: _clampThread, ...clampTurn } = Turns.projection;
/** An installed agent with a default model, which an unusable thread agent gives way to. */
const claude = provider({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  displayName: "Claude",
  models: [
    { slug: "claude-opus-4-6", name: "Opus", isDefault: true, isCustom: false, capabilities: null },
  ],
});

/** A thread nobody has written in yet, on `instance`, on a server with `providers`. */
const unstarted = (
  instance: string,
  primary: Omit<NonNullable<PlayAppOptions["primary"]>, "shell">,
) =>
  threadApp({
    url: `/local/${THREAD}`,
    primary: {
      shell: {
        threads: [
          thread({
            id: THREAD,
            projectId: "proj-1",
            title: "New thread",
            providerInstanceId: instance,
            modelSelection: { instanceId: instance, model: "gpt-5" },
          }),
        ],
      },
      ...primary,
    },
  });

const send = Effect.fn("send")(function* (text: string) {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.expect(HtmlLocator.label("Message New thread")).toExist();
  yield* play.mounted(MountPromptEditor, edited(text));
  yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
  return play;
});

const sentInstance = Effect.map(PlayServers, (servers) =>
  servers.primary.commands.messages().map((command) => command.modelSelection?.instanceId),
);

it.effect(
  "an unstarted thread whose agent is not installed sends on an installed one [#51386]",
  () =>
    Effect.gen(function* () {
      yield* send("Hello");
      assert.deepStrictEqual(yield* sentInstance, [ProviderInstanceId.make("claudeAgent")]);
    }).pipe(
      Effect.provide(
        unstarted("codex", {
          serverConfig: {
            providers: [
              claude,
              provider({
                ...CODEX_ENCODED,
                installed: false,
                status: "error",
                auth: { status: "unknown" },
                version: null,
              }),
            ],
          },
        }),
      ),
    ),
);

it.effect("an unstarted thread whose agent is disabled sends on another one [#52113]", () =>
  Effect.gen(function* () {
    yield* send("Hello");
    assert.deepStrictEqual(yield* sentInstance, [ProviderInstanceId.make("claudeAgent")]);
  }).pipe(
    Effect.provide(
      unstarted("codex", {
        serverConfig: {
          providers: [claude, provider({ ...CODEX_ENCODED, enabled: false, status: "disabled" })],
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: false,
              },
            },
          },
        },
      }),
    ),
  ),
);

it.effect(
  "a send from an idle thread names the provider instance it starts before the run exists [#53774]",
  () => {
    const accepted = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const play = yield* send("Hello");
      // The server has the message but has not answered: the timeline says what is starting.
      yield* showWholeLists;
      yield* play.expect(Locator.text("Starting Work Codex", { exact: false })).toExist();
      yield* Deferred.succeed(accepted, undefined);
      yield* play.expect(Locator.text("Starting Work Codex", { exact: false })).toBeAbsent();
      assert.deepStrictEqual(yield* sentInstance, [ProviderInstanceId.make("codex_work")]);
    }).pipe(
      Effect.provide(
        unstarted("codex_work", {
          serverConfig: {
            providers: [
              replay,
              provider({ ...CODEX_ENCODED, instanceId: "codex_work", displayName: "Work Codex" }),
            ],
          },
          // A thread with a finished turn, so the timeline is there to end with the starting row.
          threads: {
            timelines: {
              [THREAD]: {
                projection: {
                  ...clampTurn,
                  runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                },
              },
            },
          },
          commands: {
            decide: (command) =>
              command.type === "message.dispatch" ? Deferred.await(accepted) : Effect.void,
          },
        }),
      ),
    );
  },
);

/** Thread-1 on "Work Codex", with its finished clamp turn unless `empty`; `decide` judges sends. */
const onWorkCodex = (options: {
  readonly empty?: boolean;
  readonly decide?: NonNullable<NonNullable<PlayAppOptions["primary"]>["commands"]>["decide"];
}) =>
  unstarted("codex_work", {
    serverConfig: {
      providers: [
        replay,
        provider({ ...CODEX_ENCODED, instanceId: "codex_work", displayName: "Work Codex" }),
      ],
    },
    ...(options.empty === true
      ? {}
      : {
          threads: {
            timelines: {
              [THREAD]: {
                projection: {
                  ...clampTurn,
                  runs: [Turns.run("run-1", 1, "completed", "msg-user")],
                },
              },
            },
          },
        }),
    ...(options.decide === undefined ? {} : { commands: { decide: options.decide } }),
  });

const starting = Locator.text("Starting Work Codex", { exact: false });

it.effect("a send the server refuses takes the starting row with it", () =>
  Effect.gen(function* () {
    const play = yield* send("Hello");
    yield* showWholeLists;
    yield* play.expect(starting).toBeAbsent();
    // The draft comes back for another try.
    yield* play.expect(Locator.text("Hello", { exact: false })).toExist();
  }).pipe(
    Effect.provide(
      onWorkCodex({
        decide: (command) =>
          command.type === "message.dispatch"
            ? Effect.fail(refusal(command, "The thread is busy.", "dispatch"))
            : Effect.void,
      }),
    ),
  ),
);

it.effect("a rewind after a send leaves no starting row behind", () =>
  Effect.gen(function* () {
    const server = (yield* PlayServers).primary;
    const play = yield* send("Hello");
    yield* showWholeLists;
    const sent = server.threads.projection(THREAD);
    const run = sent?.runs.find((candidate) => candidate.status === "starting");
    const prompt = sent?.turnItems.find(
      (item) => item.type === "user_message" && item.runId === run?.id,
    );
    assert.isDefined(run);
    assert.isDefined(prompt);
    // The turn ends, and a rewind rolls it back: the thread shows the turns it had before the send.
    const now = Timeline.at(40);
    const base = { threadId: run!.threadId, runId: run!.id, occurredAt: now };
    server.threads.emit(THREAD, [
      {
        ...base,
        type: "run.updated",
        providerInstanceId: run!.providerInstanceId,
        payload: { ...run!, status: "rolled_back", completedAt: now },
      },
      { ...base, type: "turn-item.updated", payload: { ...prompt!, updatedAt: now } },
    ]);
    yield* play.expect(Locator.text("Hello", { exact: false })).toBeAbsent();
    yield* play.expect(starting).toBeAbsent();
  }).pipe(Effect.provide(onWorkCodex({}))),
);

it.effect("an empty thread's first send shows its starting row, not the empty state", () => {
  const accepted = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const play = yield* send("Hello");
    yield* showWholeLists;
    yield* play.expect(starting).toExist();
    yield* play.expect(Locator.text("No messages yet", { exact: false })).toBeAbsent();
    yield* Deferred.succeed(accepted, undefined);
    yield* play.expect(starting).toBeAbsent();
  }).pipe(
    Effect.provide(
      onWorkCodex({
        empty: true,
        decide: (command) =>
          command.type === "message.dispatch" ? Deferred.await(accepted) : Effect.void,
      }),
    ),
  );
});

it.effect(
  "a first send that waits on git status stops when the user leaves, and keeps the draft [#65041]",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const router = yield* Router.Router;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("What should we build in", { exact: false })).toExist();
      const draftUrl = router.location().url;
      assert.match(draftUrl, /^\/draft\//);
      // Two models start in worktrees, which wait for the checkout's status that never comes.
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.type(HtmlLocator.label("Search models"), "show");
      yield* play.keydown(HtmlLocator.label("Search models"), "Enter", { shift: true });
      yield* play.keydown(HtmlLocator.label("Search models"), "Escape");
      yield* play.mounted(MountPromptEditor, edited("send after leaving"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.mounted(MountPromptEditor, edited(""));

      yield* play.click(HtmlLocator.role("button", { name: /^Try Effect UI/ }));
      yield* play.expect(Locator.text("Message not sent")).toExist();
      assert.strictEqual(router.location().url, "/local/thread-1");
      assert.deepStrictEqual(server.commands.launches, []);

      yield* play.click(HtmlLocator.role("button", { name: "Open draft" }));
      assert.strictEqual(router.location().url, draftUrl);
      yield* play.expect(HtmlLocator.role("button", { name: "Submit message" })).toExist();
      assert.strictEqual(yield* editorValue, "send after leaving");
      // Sending again closes the notice.
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      // The notice closes: it is left only in its ending transition.
      yield* play.expect(Locator.attr("data-ending-style", "")).toHaveCount(1);
    }).pipe(
      Effect.provide(
        threadApp({
          url: "/new",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
          },
        }),
      ),
    ),
);

/** apps/web's composer drafts file, as far as a thread's draft entry. */
const decodeSavedDrafts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      state: Schema.Struct({
        draftsByThreadKey: Schema.Record(
          Schema.String,
          Schema.Record(Schema.String, Schema.Unknown),
        ),
      }),
    }),
  ),
);

it.effect(
  "a sent draft's model, traits and permissions stay in the thread it starts, as apps/web's draft promotion",
  () =>
    Effect.gen(function* () {
      const server = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(Locator.text("What should we build in", { exact: false })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.click(Locator.text("High", { exact: false }));
      yield* play.keydown(HtmlLocator.label("Search models"), "Escape");
      yield* play.click(HtmlLocator.role("button", { name: /^Permissions/ }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: "Supervised" }));
      yield* play.mounted(MountPromptEditor, edited("hi"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      const threadId = server.commands.launches[0]?.threadId;
      assert.isDefined(threadId);
      // apps/web moves the draft's composer draft, picks and all, to the thread's key.
      const drafts = yield* decodeSavedDrafts(
        (yield* storedInTab).local?.["t3code:composer-drafts:v1"],
      );
      const entry = drafts.state.draftsByThreadKey[`${PRIMARY_ENVIRONMENT_ID}:${threadId}`];
      // The draft's own entry goes with the move.
      assert.deepStrictEqual(Object.keys(drafts.state.draftsByThreadKey), [
        `${PRIMARY_ENVIRONMENT_ID}:${threadId}`,
      ]);
      assert.deepInclude(entry, {
        activeProvider: "codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      assert.deepInclude(
        (entry?.modelSelectionByProvider as Record<string, unknown> | undefined)?.codex,
        { model: "gpt-5", options: [{ id: "reasoningEffort", value: "high" }] },
      );
    }).pipe(
      Effect.provide(
        threadApp({
          // A draft in a project, whose session and picks are saved under its own key.
          url: "/new?env=local&project=proj-1",
          primary: {
            shell: {
              threads: [thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI" })],
            },
          },
        }),
      ),
    ),
);
