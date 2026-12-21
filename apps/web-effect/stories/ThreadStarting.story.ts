import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { AppNoDeps } from "../src/components/App.ts";
import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { AppRoute } from "../src/routes.ts";
import { edited } from "../testkit/ComposerHost.ts";
import { thread } from "../testkit/FakeServer.ts";
import * as Turns from "../testkit/fixtures/Turns.ts";
import { CODEX_ENCODED, provider, replay } from "../testkit/fixtures/ServerData.ts";
import { type PlayAppOptions, PlayServers } from "../testkit/PlayApp.ts";
import { threadApp } from "../testkit/ThreadHost.ts";
import { showWholeLists } from "../testkit/Viewport.ts";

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
      yield* play.expect(Locator.text("Starting Work Codex")).toExist();
      yield* Deferred.succeed(accepted, undefined);
      yield* play.expect(Locator.text("Starting Work Codex")).toBeAbsent();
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
