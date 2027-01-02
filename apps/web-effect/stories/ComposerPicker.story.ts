import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";

import { ComposerEvents } from "../src/components/Composer.ts";
import { ComposerAsk } from "../src/components/composer/composerState.ts";

import { MountPromptEditor } from "../src/components/composer/promptEditor/PromptEditor.ts";
import { MeasurePermissionsFit } from "../src/components/composer/permissionsFit.ts";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import { PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";
import {
  CODEX_ENCODED,
  codex,
  type FakeAnswers,
  provider,
  replay,
  PULL_REQUESTS,
  thread,
  WORKSPACE_FILES,
} from "../testkit/FakeServer.ts";

import {
  HostedComposer,
  commandTypes,
  composerApp,
  draftComposerProps,
  edited,
  editorValue,
  expectDraft,
  modelOptions,
  playComposer,
  playComposerWithCodex,
  sentMessages,
  submitRequested,
  threadComposerProps,
} from "../testkit/ComposerHost.ts";

// apps/web's /usage-limits: the selected provider's limits open in the banner dock.
const codexWithLimits = (usageLimits: boolean, resetCredits = 0) =>
  provider({
    instanceId: "codex",
    displayName: "Codex",
    auth: { status: "authenticated", label: "Pro" },
    slashCommands: [{ name: "usage-limits", description: "Show this provider's usage limits" }],
    ...(usageLimits
      ? {
          usageLimits: {
            checkedAt: "2026-11-26T12:00:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 38,
                resetsAt: "2026-11-26T15:00:00.000Z",
                windowDurationMins: 300,
              },
            ],
            ...(resetCredits > 0 ? { resetCredits: { availableCount: resetCredits } } : {}),
          },
        }
      : {}),
  });

const usageLimitsComposer = (usageLimits: boolean, resetCredits = 0, answers: FakeAnswers = {}) =>
  composerApp({
    url: "/threads/thread-1",
    primary: {
      serverConfig: { providers: [replay, codexWithLimits(usageLimits, resetCredits)] },
      answers,
    },
  });

it.effect("composer inserts @ and # mentions, and sends model options and thread context", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      threadId: ThreadId.make("thread-1"),
      environmentId: PRIMARY_ENVIRONMENT_ID,
      cwd: "/workspace/codething-mvp",
      isRunning: false,
      isSending: false,
      provider: ProviderInstanceId.make("codex"),
      model: "gpt-5",
      interactionMode: "default",
      modelOptions,
      sendsDirectly: true,
      projectId: ProjectId.make("proj-1"),
    });
    const prompt = HtmlLocator.label("Message");

    yield* play.mounted(MountPromptEditor, edited("Look at @Thread"));
    yield* play.expect(Locator.text("ThreadView.ts", { exact: false })).toExist();
    yield* play.keydown(prompt, "Enter");
    yield* expectDraft(
      play,
      "Look at [ThreadView.ts](apps/web-effect/src/components/ThreadView.ts) ",
    );

    yield* play.mounted(
      MountPromptEditor,
      edited("Look at [ThreadView.ts](apps/web-effect/src/components/ThreadView.ts) #14"),
    );
    // The `#` list waits out apps/web's 180 ms debounce before it reads the host.
    yield* TestClock.adjust("200 millis");
    yield* play.expect(Locator.text("#142", { exact: false })).toExist();
    yield* play.keydown(prompt, "Enter");
    yield* expectDraft(
      play,
      "Look at [ThreadView.ts](apps/web-effect/src/components/ThreadView.ts) [#142 feat(web-effect): port T3 Code web app to @effect/ui](https://github.com/pingdotgg/t3code/pull/142) ",
    );

    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.click(Locator.text("High", { exact: false }));
    yield* play.expect(HtmlLocator.role("button", { name: /^GPT-5/ })).toHaveText(/High/);

    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    const sent = yield* sentMessages;
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(sent[0]?.modelSelection?.options, [
      { id: "reasoningEffort", value: "high" },
    ]);
    assert.deepStrictEqual(sent[0]?.dispatchMode, { type: "start_immediately" });
  }).pipe(
    Effect.provide(
      playComposer({
        workspace: {
          files: WORKSPACE_FILES,
          searches: { Thread: ["apps/web-effect/src/components/ThreadView.ts"] },
        },
        pullRequests: { entries: PULL_REQUESTS },
      }),
    ),
  ),
);

it.effect("the @ menu keeps a model found by its provider past a space, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    for (const typed of ["@codex", "@codex ", "@codex g", "@codex gpt", "@gpt codex"]) {
      yield* play.mounted(MountPromptEditor, edited(typed));
      yield* play.expect(HtmlLocator.role("option", { name: /^GPT-5/ })).toExist();
    }
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "the @ menu leaves out a model Settings hides, though the thread is on it, as apps/web",
  () => {
    const mini = {
      slug: "gpt-5-mini",
      name: "GPT-5 mini",
      isCustom: false,
      capabilities: CODEX_ENCODED.models[0]!.capabilities,
    };
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        modelOptions: [
          ...modelOptions.map((option) =>
            option.model === "gpt-5" ? { ...option, isHidden: true } : option,
          ),
          {
            provider: ProviderInstanceId.make("codex"),
            providerLabel: "Codex",
            model: "gpt-5-mini",
            modelLabel: "GPT-5 mini",
          },
        ],
      });
      yield* play.mounted(MountPromptEditor, edited("@gpt"));
      yield* play.expect(HtmlLocator.role("option", { name: /^GPT-5 mini/ })).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: /^GPT-5(?! mini)/ })).toBeAbsent();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: {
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
  },
);

/** `@astra` over a thread titled "Trial attract demos", which only a typo matches, and `file`. */
const typoMenu = (file: string) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("@astra"));
    const name = file.slice(file.lastIndexOf("/") + 1);
    yield* play.expect(HtmlLocator.role("option", { name: new RegExp(`^${name}`) })).toExist();
    return { play, typoThread: HtmlLocator.role("option", { name: /Trial attract demos/ }) };
  }).pipe(
    Effect.provide(
      playComposer({
        shell: {
          threads: [
            thread({ id: "thread-1", projectId: "proj-1" }),
            thread({ id: "thread-attract", projectId: "proj-1", title: "Trial attract demos" }),
          ],
        },
        workspace: { files: WORKSPACE_FILES, searches: { astra: [file] } },
      }),
    ),
  );

it.effect("the @ menu offers a thread found by a typo only when no result holds the text", () =>
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const { play, typoThread } = yield* typoMenu("src/aStreamReader.ts");
      yield* play.expect(typoThread).toExist();
    }).pipe(Effect.scoped);
    const { play, typoThread } = yield* typoMenu("src/astra/index.ts");
    yield* play.expect(typoThread).toBeAbsent();
  }),
);

it.effect(
  "Ctrl/Cmd+Enter sends instead of picking a composer menu item, as apps/web [#51427]",
  () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* core.updateClientSettings({ sendShortcut: "mod-enter" });
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.mounted(MountPromptEditor, edited("/usage"));
      yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { meta: true, code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "/usage"));
      assert.deepStrictEqual(
        (yield* sentMessages).map((message) => message.text),
        ["/usage"],
      );
    }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("the picker's Permissions menu opens on the checked mode and Tab closes it", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "full-access",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    const checked = HtmlLocator.role("menuitemradio", { name: "Full access" });
    yield* play.expect(checked).toBeFocused();
    yield* play.press("Tab");
    yield* play
      .expect(HtmlLocator.role("button", { name: "Permissions: Full access" }))
      .toHaveAttribute("aria-expanded", "false");
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Escape on a composer menu hands focus back to the prompt, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "approval-required",
    });
    const trigger = HtmlLocator.role("button", { name: /^Permissions:/ });
    yield* play.click(trigger);
    yield* play.keydown(HtmlLocator.role("menuitemradio", { name: /^Supervised/ }), "Escape");
    yield* play.expect(trigger).toHaveAttribute("aria-expanded", "false");
    yield* play.expect(Locator.attr("data-composer-prompt", "true")).toBeFocused();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Escape on the picker's Permissions menu hands focus back to the prompt", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "full-access",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
    yield* play.keydown(HtmlLocator.role("menuitemradio", { name: "Full access" }), "Escape");
    yield* play.expect(Locator.attr("data-composer-prompt", "true")).toBeFocused();
  }).pipe(Effect.provide(playComposer())),
);

// apps/web measures the footer: the chip drops its label, then moves into the menu.
it.effect("a narrow footer's More composer controls menu holds the permissions", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      runtimeMode: "approval-required",
    });
    yield* play.expect(HtmlLocator.role("button", { name: "More composer controls" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: /^Permissions:/ })).toExist();
    // First the label leaves, as apps/web's icon-only block; the chip keeps its name.
    yield* play.mounted(MeasurePermissionsFit, { overflow: false, compact: true });
    yield* play.expect(HtmlLocator.role("button", { name: /^Permissions:/ })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: "More composer controls" })).toBeAbsent();
    yield* play.mounted(MeasurePermissionsFit, { overflow: true, compact: false });
    yield* play.expect(HtmlLocator.role("button", { name: /^Permissions:/ })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "More composer controls" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Full access/ }));
    // Back on the default mode, neither the chip nor its overflow has anything to show.
    yield* play.expect(HtmlLocator.role("button", { name: "More composer controls" })).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a thread whose provider the server no longer offers points to provider settings", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("retired"),
    });
    yield* play.expect(HtmlLocator.role("button", { name: "Open provider settings" })).toExist();
    yield* play.expect(HtmlLocator.role("button", { name: /^GPT-5/ })).toBeAbsent();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("Left in an empty model search moves focus to the provider rail", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play.keydown(HtmlLocator.label("Search models"), "ArrowLeft");
    yield* play.expect(HtmlLocator.role("button", { name: "Codex" })).toBeFocused();
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a signed-out provider's tab offers setup in place of its models", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Showcase/ }));
    yield* play.click(HtmlLocator.role("button", { name: "Codex: Unavailable." }));
    yield* play.expect(Locator.text("Open provider setup to sign in.", { exact: false })).toExist();
    yield* play.expect(HtmlLocator.role("option", { name: "GPT-5, Codex" })).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Open provider setup" }));
    yield* play.expect(HtmlLocator.label("Search models")).toBeAbsent();
  }).pipe(
    Effect.provide(
      playComposerWithCodex({
        status: "error",
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: false },
      }),
    ),
  ),
);

it.effect(
  "a provider tab names the models an update unlocks, with a link to provider settings",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.click(HtmlLocator.role("button", { name: "Codex" }));
      yield* play
        .expect(
          Locator.text("Update the Codex CLI to v0.130.0 or newer to use GPT-6.", { exact: false }),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Provider settings" })).toExist();
    }).pipe(
      Effect.provide(
        playComposerWithCodex({
          updateRequiredModels: [{ slug: "gpt-6", name: "GPT-6", minVersion: "0.130.0" }],
        }),
      ),
    ),
);

it.effect("a model's notice from its provider shows under its name in the picker (#65481)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("option", { name: "GPT-5, Codex" }),
          Locator.text("Uses premium requests at 1x.", { exact: true }),
        ),
      )
      .toExist();
  }).pipe(
    Effect.provide(
      playComposerWithCodex({
        models: CODEX_ENCODED.models.map((model) => ({
          ...model,
          notice: "Uses premium requests at 1x.",
        })),
      }),
    ),
  ),
);

// apps/web's ResetCredits: "Use reset" asks first, then says how the redemption went.
it.effect("a banked reset credit is spent from the usage limits after confirming", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("1 reset credit banked", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Use reset" }));
    yield* play.expect(Locator.text("Use a reset credit?", { exact: false })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Use credit" }));
    yield* play
      .expect(Locator.text("Reset applied. Your windows have cleared.", { exact: false }))
      .toExist();
  }).pipe(
    Effect.provide(
      usageLimitsComposer(true, 1, {
        [WS_METHODS.providerConsumeResetCredit]: () => ({ outcome: "reset" }),
      }),
    ),
  ),
);

it.effect("sending /usage-limits opens the provider's usage limits, which Dismiss closes", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("Usage limits", { exact: false })).toExist();
    yield* play.expect(Locator.text("Codex · Pro", { exact: false })).toExist();
    yield* play.expect(Locator.text("62% left", { exact: false })).toExist();
    yield* expectDraft(play, "");
    assert.strictEqual((yield* sentMessages).length, 0);

    yield* play.click(HtmlLocator.role("button", { name: "Dismiss usage limits" }));
    yield* play.expect(Locator.text("Usage limits", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("Escape dismisses the usage limits card before it can stop the turn, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const card = Locator.text("Usage limits", { exact: false });
    for (const from of ["prompt", "page"] as const) {
      yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
      yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
      yield* play.expect(card).toExist();
      // A held Escape, as after closing a dialog, leaves the card open.
      if (from === "page") {
        yield* play.press("Escape", { repeat: true });
        yield* play.expectIgnored();
        yield* play.expect(card).toExist();
      }
      if (from === "prompt") yield* play.keydown(HtmlLocator.label("Message"), "Escape");
      else yield* play.press("Escape");
      yield* play.expect(card).toBeAbsent();
    }
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

// apps/web's "Show usage consumed": the bars fill with what is used.
it.effect("usage limits read as used when Show usage consumed is on", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    yield* core.updateClientSettings({ usageLimitsShowUsed: true });
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* play.expect(Locator.text("38% used", { exact: false })).toExist();
    yield* play.expect(Locator.text("62% left", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("picking /usage-limits in the slash menu opens the usage limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage"));
    yield* play.click(HtmlLocator.role("option", { name: /\/usage-limits/ }));
    yield* play.expect(Locator.text("62% left", { exact: false })).toExist();
    yield* expectDraft(play, "");
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("a modified Tab leaves the slash menu's highlighted command unpicked [#58654]", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage"));
    yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
    const prompt = HtmlLocator.label("Message");
    for (const modifiers of [{ ctrl: true }, { meta: true }, { alt: true }]) {
      yield* play.keydown(prompt, "Tab", modifiers);
      yield* play.expectIgnored();
    }
    yield* play.expect(Locator.text("62% left", { exact: false })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("option", { name: /\/usage-limits/ })).toExist();
    yield* play.keydown(prompt, "Tab");
    yield* play.expect(Locator.text("62% left", { exact: false })).toExist();
  }).pipe(Effect.provide(usageLimitsComposer(true))),
);

it.effect("/usage-limits goes to a provider that reports no limits", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    assert.strictEqual((yield* sentMessages)[0]?.text, "/usage-limits");
    yield* play.expect(Locator.text("Usage limits", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(usageLimitsComposer(false))),
);

// apps/web's `composerEmpty` in the composer's own shortcuts: a rule gated on it runs only while
// the draft holds nothing.
it.effect("a composer shortcut gated on composerEmpty skips a draft that holds text", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    const picker = HtmlLocator.label("Search models");
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expect(picker).toExist();
    yield* play.keydown(picker, "Escape");
    yield* play.expect(picker).toBeAbsent();

    yield* play.mounted(MountPromptEditor, edited("Keep this"));
    yield* play.press("y", { meta: true, alt: true });
    yield* play.expectIgnored();
    yield* play.expect(picker).toBeAbsent();
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: {
          serverConfig: {
            keybindings: [
              ...DEFAULT_RESOLVED_KEYBINDINGS,
              ...compileResolvedKeybindingsConfig([
                { key: "mod+alt+y", command: "modelPicker.toggle", when: "composerEmpty" },
              ]),
            ],
          },
        },
      }),
    ),
  ),
);

it.effect(
  "an open permissions picker asks which modes the folder rules out, and lists them unavailable",
  () => {
    const asked: Array<unknown> = [];
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        runtimeMode: "approval-required",
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.lengthOf(asked, 0);
      yield* play.click(HtmlLocator.role("button", { name: /^Permissions:/ }));
      yield* play
        .expect(Locator.text("Your Claude settings turn auto mode off.", { exact: false }))
        .toExist();
      yield* play
        .expect(HtmlLocator.role("menuitemradio", { name: /^Auto/ }))
        .toHaveAttribute("aria-disabled", "true");
      assert.deepStrictEqual(asked, [{ instanceId: "codex", cwd: "/workspace/codething-mvp" }]);
    }).pipe(
      Effect.provide(
        playComposer({
          answers: {
            [WS_METHODS.serverGetProviderRuntimeModeLimits]: (request) => {
              asked.push(request);
              return { limits: [{ mode: "auto", reason: "user-settings" }] };
            },
          },
        }),
      ),
    );
  },
);

it.effect(
  "Right arrow in the model search picks the highlighted model and stays in the picker",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      const search = HtmlLocator.label("Search models");
      yield* play.type(search, "show");
      yield* play.keydown(search, "ArrowRight", { selectionStart: "show".length });
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "SelectedModel"),
        [
          ComposerEvents.SelectedModel({
            provider: ProviderInstanceId.make("devReplay"),
            model: "showcase",
          }),
        ],
      );
      yield* play.expect(search).toExist();
    }).pipe(Effect.provide(playComposer())),
);

it.effect("a fallback model notice's Use action switches back to the default model", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      modelFallback: {
        key: "claude:2026-12-04T00:00:00Z",
        fallbackModelName: "GPT-5",
        defaultProviderName: "Claude",
        defaultModelName: "Opus",
        resetsAt: null,
        defaultProvider: ProviderInstanceId.make("claude"),
        defaultModel: "opus",
      },
    });
    yield* play.click(HtmlLocator.role("button", { name: "Use Opus" }));
    assert.deepStrictEqual(
      play.root.emitted.filter((event) => event._tag === "SelectedModel"),
      [
        ComposerEvents.SelectedModel({
          provider: ProviderInstanceId.make("claude"),
          model: "opus",
        }),
      ],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect(
  "a standalone command goes on the picked model, options and permission mode, saving the branch, and leaves the draft",
  () =>
    Effect.gen(function* () {
      const props = {
        ...threadComposerProps,
        checkoutBranch: "main",
        runtimeMode: "full-access" as const,
        interactionMode: "plan" as const,
      };
      const play = yield* HtmlPlay.make(HostedComposer, props);
      yield* play.mounted(MountPromptEditor, edited("half a thought"));
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.click(Locator.text("High", { exact: false }));
      yield* play.click(HtmlLocator.role("button", { name: "Permissions: Full access" }));
      yield* play.click(HtmlLocator.role("menuitemradio", { name: /^Auto/ }));
      // apps/web keeps the pick in the draft; the send saves it.
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "SelectedRuntimeMode"),
        [ComposerEvents.SelectedRuntimeMode({ runtimeMode: "auto" })],
      );
      assert.deepStrictEqual(yield* commandTypes, []);
      play.root.setProps({
        ...props,
        request: {
          seq: 4,
          ask: ComposerAsk.SendCommand({
            text: "/goal resume",
            failureMessage: "Failed to resume goal.",
          }),
        },
      });
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      assert.deepStrictEqual(yield* commandTypes, [
        "thread.metadata.update",
        "thread.runtime-mode.set",
        "thread.interaction-mode.set",
        "message.dispatch",
      ]);
      const server = (yield* PlayServers).primary;
      const [sent] = server.commands.messages();
      assert.strictEqual(sent?.text, "/goal resume");
      assert.deepStrictEqual(sent?.modelSelection?.options, [
        { id: "reasoningEffort", value: "high" },
      ]);
      assert.strictEqual(yield* editorValue, "half a thought");
      assert.isTrue(
        play.root.emitted.some((event) => event._tag === "HandledRequest" && event.seq === 4),
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("favorites toggled one after another all land in the saved list", () =>
  Effect.gen(function* () {
    const core = yield* SettingsCoreApi.SettingsCoreApi;
    const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
    yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    const star = (row: string) =>
      Locator.inside(HtmlLocator.role("option", { name: row }), Locator.attr("aria-pressed"));
    const search = HtmlLocator.label("Search models");
    yield* play.click(star("GPT-5, Codex"));
    yield* play.type(search, "show");
    yield* play.click(star("Showcase, Replay (dev)"));
    yield* play.type(search, "gpt");
    yield* play.click(star("GPT-5, Codex"));
    const saved = yield* core.clientSettings.pipe(Stream.runHead);
    assert.deepStrictEqual(
      Option.getOrThrow(saved).favorites.map((favorite) => favorite.model),
      ["showcase"],
    );
  }).pipe(Effect.provide(playComposer())),
);

it.effect("a picked model starts with the traits last chosen for it, as apps/web", () => {
  const mini = {
    slug: "gpt-5-mini",
    name: "GPT-5 mini",
    isCustom: false,
    capabilities: CODEX_ENCODED.models[0]!.capabilities,
  };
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
    // Choosing a trait on GPT-5 remembers it for GPT-5.
    const onGpt5 = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      modelOptions: withMini,
    });
    yield* onGpt5.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
    yield* onGpt5.click(Locator.text("High", { exact: false }));
    // A composer on another model that picks GPT-5 starts it with that trait.
    const onMini = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      model: "gpt-5-mini",
      modelOptions: withMini,
    });
    yield* onMini.click(Locator.attr("data-chat-provider-model-picker", "true"));
    yield* onMini.type(HtmlLocator.label("Search models"), "gpt-5 ");
    yield* onMini.keydown(HtmlLocator.label("Search models"), "Enter");
    assert.deepStrictEqual(
      onMini.root.emitted.filter((event) => event._tag === "SelectedModel"),
      [
        ComposerEvents.SelectedModel({
          provider: ProviderInstanceId.make("codex"),
          model: "gpt-5",
          options: [{ id: "reasoningEffort", value: "high" }],
        }),
      ],
    );
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: {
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
  "sending to several models keeps the effort chosen for each, as apps/web (#65166)",
  () => {
    const mini = {
      slug: "gpt-5-mini",
      name: "GPT-5 mini",
      isCustom: false,
      capabilities: CODEX_ENCODED.models[0]!.capabilities,
    };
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
      // GPT-5 was last used on High.
      const onGpt5 = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        modelOptions: withMini,
      });
      yield* onGpt5.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* onGpt5.click(Locator.text("High", { exact: false }));
      // A new thread's draft on GPT-5 mini that also starts GPT-5.
      const draft = yield* HtmlPlay.make(HostedComposer, {
        ...draftComposerProps(PRIMARY_ENVIRONMENT_ID),
        model: "gpt-5-mini",
        modelOptions: withMini,
        selectedModels: ["codex::gpt-5-mini", "codex::gpt-5"],
      });
      yield* draft.mounted(MountPromptEditor, edited("Ship it"));
      yield* draft.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* draft.mounted(MountPromptEditor, submitRequested(1, "Ship it"));
      const submitted = draft.root.emitted.find((event) => event._tag === "SubmittedPrompt");
      assert.deepStrictEqual(
        submitted?._tag === "SubmittedPrompt" ? submitted.selectedModelOptions : null,
        { "codex::gpt-5": [{ id: "reasoningEffort", value: "high" }] },
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: {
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
  },
);

it.effect(
  "a custom endpoint's initials keep a flag or a joined emoji whole, as apps/web [#50979]",
  () => {
    const endpoint = (instanceId: string, driver: string, displayName: string) =>
      provider({
        instanceId,
        driver,
        displayName,
        models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      });
    const option = (instanceId: string, label: string) => ({
      provider: ProviderInstanceId.make(instanceId),
      providerLabel: label,
      model: "default",
      modelLabel: "Default",
    });
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        modelOptions: [...modelOptions, option("tokyo", "🇯🇵 Tokyo"), option("home", "👨‍👩‍👧 Home")],
      });
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      yield* play.expect(Locator.text("🇯🇵T", { exact: false })).toExist();
      yield* play.expect(Locator.text("👨‍👩‍👧H", { exact: false })).toExist();
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: {
            serverConfig: {
              providers: [
                replay,
                codex,
                endpoint("tokyo", "openaiCompatible", "🇯🇵 Tokyo"),
                endpoint("home", "someUnknownDriver", "👨‍👩‍👧 Home"),
              ],
            },
          },
        }),
      ),
    );
  },
);

it.effect(
  "usage limits open at once while the machine reconnects, Use waiting for its session, as apps/web",
  () =>
    Effect.gen(function* () {
      const { host } = (yield* PlayServers).primary;
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      host.endpointBehavior().failSocketOpen = true;
      host.dropSockets();
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      yield* play.mounted(MountPromptEditor, edited("/usage-limits"));
      yield* play.keydown(HtmlLocator.label("Message"), "Enter", { code: "Enter" });
      yield* play.mounted(MountPromptEditor, submitRequested(1, "/usage-limits"));
      yield* play.expect(Locator.text("1 reset credit banked", { exact: false })).toExist();
      const use = HtmlLocator.role("button", { name: "Use reset" });
      yield* play.expect(use).toHaveAttribute("disabled", "");
      host.endpointBehavior().failSocketOpen = false;
      yield* TestClock.adjust("10 seconds");
      yield* play.expect(Locator.and(use, Locator.not(Locator.attr("disabled")))).toExist();
    }).pipe(Effect.provide(usageLimitsComposer(true, 1))),
);

it.effect(
  "an @ search stays open across a space while a name still fits, and shows nothing for prose, as apps/web (#64672)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      const notes = HtmlLocator.role("option", { name: /My Notes\.md/ });

      yield* play.mounted(MountPromptEditor, edited("Look at @My"));
      yield* play.expect(notes).toExist();
      yield* play.mounted(MountPromptEditor, edited("Look at @My "));
      yield* play.mounted(MountPromptEditor, edited("Look at @My No"));
      yield* play.expect(notes).toExist();

      // No name holds the words after an unpicked `@README`, so they are prose with no menu.
      yield* play.mounted(MountPromptEditor, edited("Then @README"));
      yield* play.expect(HtmlLocator.role("option", { name: /README\.md/ })).toExist();
      yield* play.mounted(MountPromptEditor, edited("Then @README "));
      yield* play.mounted(MountPromptEditor, edited("Then @README thanks"));
      yield* play.expect(HtmlLocator.role("option", { name: /README\.md/ })).toBeAbsent();
      yield* play.expect(HtmlLocator.role("listbox")).toBeAbsent();
    }).pipe(
      Effect.provide(
        playComposer({
          workspace: {
            files: { ...WORKSPACE_FILES, "docs/My Notes.md": "# Notes\n" },
            searches: {
              My: ["docs/My Notes.md"],
              "My ": ["docs/My Notes.md"],
              "My No": ["docs/My Notes.md"],
              README: ["README.md"],
              "README ": ["README.md"],
              "README thanks": [],
            },
          },
        }),
      ),
    ),
);

it.effect(
  "an ACP agent keeps its chosen provider when another model is picked, as apps/web (#61289)",
  () => {
    const agent = ProviderInstanceId.make("agent");
    const providerChoice = {
      id: "provider",
      label: "Provider",
      type: "select" as const,
      options: [
        { id: "openai", label: "OpenAI" },
        { id: "anthropic", label: "Anthropic" },
      ],
    };
    const model = (slug: string) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: { optionDescriptors: [providerChoice] },
    });
    const option = (slug: string) => ({
      provider: agent,
      providerLabel: "Agent",
      model: slug,
      modelLabel: slug,
    });
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, {
        ...threadComposerProps,
        provider: agent,
        model: "alpha",
        modelSelectionOptions: [{ id: "provider", value: "anthropic" }],
        modelOptions: [option("alpha"), option("beta")],
      });
      yield* play.click(Locator.attr("data-chat-provider-model-picker", "true"));
      yield* play.type(HtmlLocator.label("Search models"), "beta");
      yield* play.keydown(HtmlLocator.label("Search models"), "Enter");
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "SelectedModel"),
        [
          ComposerEvents.SelectedModel({
            provider: agent,
            model: "beta",
            options: [{ id: "provider", value: "anthropic" }],
          }),
        ],
      );
    }).pipe(
      Effect.provide(
        composerApp({
          url: "/threads/thread-1",
          primary: {
            serverConfig: {
              providers: [
                replay,
                provider({
                  instanceId: "agent",
                  driver: "acpRegistry",
                  displayName: "Agent",
                  models: [model("alpha"), model("beta")],
                }),
              ],
            },
          },
        }),
      ),
    );
  },
);

it.effect(
  "the model search leaves composing, held and modified Enter and Escape alone, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, threadComposerProps);
      yield* play.click(HtmlLocator.role("button", { name: /^GPT-5/ }));
      const search = HtmlLocator.label("Search models");
      yield* play.type(search, "show");
      for (const details of [
        { composing: true },
        { repeat: true },
        { ctrl: true },
        { meta: true },
        { alt: true },
      ]) {
        for (const key of ["Enter", "Escape"]) {
          yield* play.keydown(search, key, details);
          yield* play.expectIgnored();
        }
      }
      yield* play.keydown(search, "Escape", { shift: true });
      yield* play.expectIgnored();
      yield* play.expect(search).toExist();
      assert.deepStrictEqual(
        play.root.emitted.filter((event) => event._tag === "SelectedModel"),
        [],
      );
      yield* play.keydown(search, "Enter");
      assert.deepStrictEqual(
        play.root.emitted
          .filter((event) => event._tag === "SelectedModel")
          .map((event) => event.model),
        ["showcase"],
      );
    }).pipe(Effect.provide(playComposer())),
);

it.effect("turning an option off moves the effort it cannot run with, as apps/web", () => {
  const grok = ProviderInstanceId.make("grok");
  const thinkingOff = [{ id: "thinking", value: false }];
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
          { id: "max", label: "Max", conflictsWith: thinkingOff },
        ],
      },
      { id: "thinking", label: "Thinking", type: "boolean" as const, currentValue: true },
    ],
  };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedComposer, {
      ...threadComposerProps,
      provider: grok,
      model: "grok-build",
      modelSelectionOptions: [{ id: "effort", value: "max" }],
      modelOptions: [
        { provider: grok, providerLabel: "Grok", model: "grok-build", modelLabel: "Grok Build" },
      ],
      sendsDirectly: true,
    });
    yield* play.click(HtmlLocator.role("button", { name: /^Grok Build/ }));
    yield* play.click(Locator.text("Thinking", { exact: false }));
    yield* play.mounted(MountPromptEditor, edited("hello"));
    yield* play.click(HtmlLocator.role("button", { name: "Submit message" }));
    yield* expectDraft(play, "");
    const sent = yield* sentMessages;
    assert.deepStrictEqual(sent[0]?.modelSelection?.options, [
      { id: "effort", value: "high" },
      { id: "thinking", value: false },
    ]);
  }).pipe(
    Effect.provide(
      composerApp({
        url: "/threads/thread-1",
        primary: {
          serverConfig: {
            providers: [
              replay,
              provider({
                instanceId: "grok",
                driver: "cursor",
                displayName: "Grok",
                models: [{ slug: "grok-build", name: "Grok Build", isCustom: false, capabilities }],
              }),
            ],
          },
        },
      }),
    ),
  );
});
