import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { EnvironmentId, type ServerConfig, ThreadId } from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { DEFAULT_RESOLVED_KEYBINDINGS } from "../../lib/keybindings.ts";
import { AppRoute, DraftId } from "../../routes.ts";
import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { AppNoDeps } from "../App.ts";
import { paletteShortcut } from "../CommandPalette.ts";
import { CheckAuth } from "./appCommands.ts";
import { AppMessage, type AppModel } from "./appSchema.ts";
import { stateOf } from "./appShells.ts";
import { emptyStore, homeEnvironmentOf } from "./appState.ts";
import { shortcutOf } from "./appShortcuts.ts";

const noShells = Object.assign([], { get: () => Option.none() });

// A signed-in App whose client settings and server config have not loaded: the default keymap.
const appStory = (route: AppRoute) =>
  Effect.map(Story.make(AppNoDeps, { route }), (s) =>
    s
      .keepPending("clientSettings")
      .resolve(CheckAuth, AppMessage.CheckedAuth({ authenticated: true, reason: "" })),
  );

const press = (key: string, modifiers: { meta?: boolean; shift?: boolean } = {}) => ({
  key,
  code: "",
  shift: modifiers.shift ?? false,
  ctrl: false,
  alt: false,
  meta: modifiers.meta ?? false,
  composing: false,
  repeat: false,
  altGraph: false,
  editable: false,
  selectionStart: null,
  selectionEnd: null,
  selectionDirection: null,
  defaultPrevented: false,
  timeStamp: 0,
  modal: false,
});

// The keymap's `mod` is Meta on a Mac, which these presses use.
const onMac = <A>(run: () => A): A => {
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  try {
    return run();
  } finally {
    if (platform) Object.defineProperty(navigator, "platform", platform);
  }
};

const shortcut = (
  model: AppModel,
  key: ReturnType<typeof press>,
  phase: "capture" | "bubble",
  config: AsyncResult.AsyncResult<ServerConfig, unknown> = AsyncResult.initial(),
) =>
  onMac(() =>
    shortcutOf(
      stateOf(model, {
        shells: noShells,
        clientSettings: AsyncResult.initial(),
        config,
        environmentConfigs: noShells,
      }),
      DEFAULT_RESOLVED_KEYBINDINGS,
      key,
      phase,
      { rightPanel: emptyStore("rightPanel"), terminal: emptyStore("terminal") },
    ),
  );

describe("App shortcuts", () => {
  it.effect("takes Mod+F on a thread only when its server searches threads", () =>
    Effect.gen(function* () {
      const thread = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("t-1") };
      const s = yield* appStory(AppRoute.EnvironmentThread({ params: thread }));
      const find = (threadFind: boolean) =>
        shortcut(
          s.model,
          press("f", { meta: true }),
          "bubble",
          AsyncResult.success(ServerConfigFixtures.serverConfig({ threadFind })),
        );
      assert.isUndefined(find(false));
      assert.deepStrictEqual(find(true), AppMessage.PressedShortcut({ command: "chat.find" }));
    }),
  );

  it.effect("runs history in the capture phase and page commands in the bubble phase", () =>
    Effect.gen(function* () {
      const s = yield* appStory(AppRoute.Home());
      assert.deepStrictEqual(
        shortcut(s.model, press("k", { meta: true }), "bubble"),
        AppMessage.PressedShortcut({ command: "commandPalette.toggle" }),
      );
      assert.isUndefined(shortcut(s.model, press("k", { meta: true }), "capture"));
      assert.deepStrictEqual(
        shortcut(s.model, press("[", { meta: true }), "capture"),
        AppMessage.PressedShortcut({ command: "navigation.back" }),
      );
      assert.isUndefined(shortcut(s.model, press("[", { meta: true }), "bubble"));
    }),
  );

  it.effect("leaves the keys to a focused terminal and a keybinding being recorded", () =>
    Effect.gen(function* () {
      const s = yield* appStory(AppRoute.Home());
      const terminal = { ...s.model, focus: { ...s.model.focus, terminalFocus: true } };
      assert.isUndefined(shortcut(terminal, press("k", { meta: true }), "bubble"));
      const recording = { ...s.model, focus: { ...s.model.focus, keybindingCapture: true } };
      assert.isUndefined(shortcut(recording, press("[", { meta: true }), "capture"));
    }),
  );

  it.effect("F6 moves between areas, and Escape leaves the pull requests page", () =>
    Effect.gen(function* () {
      const s = yield* appStory(AppRoute.PullRequests());
      // The terminal stops its keys from bubbling, so F6 is taken in the capture phase, as apps/web.
      assert.deepStrictEqual(
        shortcut(s.model, press("F6", { shift: true }), "capture"),
        AppMessage.PressedWorkspaceFocusKey({ backward: true }),
      );
      assert.isUndefined(shortcut(s.model, press("F6"), "bubble"));
      const recording = { ...s.model, focus: { ...s.model.focus, keybindingCapture: true } };
      assert.isUndefined(shortcut(recording, press("F6"), "capture"));
      assert.deepStrictEqual(
        shortcut(s.model, press("Escape"), "bubble"),
        AppMessage.PressedEscapeOnPullRequests(),
      );
    }),
  );

  it.effect("leaves the terminal and right panel toggles to a draft, which keeps its own", () =>
    Effect.gen(function* () {
      const home = yield* appStory(AppRoute.Home());
      assert.deepStrictEqual(
        shortcut(home.model, press("j", { meta: true }), "bubble"),
        AppMessage.PressedShortcut({ command: "terminal.toggle" }),
      );
      const draft = yield* appStory(AppRoute.Draft({ params: { draftId: DraftId.make("d1") } }));
      assert.isUndefined(shortcut(draft.model, press("j", { meta: true }), "bubble"));
    }),
  );

  it.effect("honors draftThreadRoute shortcuts from a draft, as apps/web (#51780, #51781)", () =>
    Effect.gen(function* () {
      const keybindings = compileResolvedKeybindingsConfig([
        { key: "mod+shift+l", command: "chat.newLocal", when: "draftThreadRoute" },
        { key: "mod+shift+p", command: "commandPalette.toggle", when: "draftThreadRoute" },
      ]);
      const pressOn = (model: AppModel, key: string) =>
        onMac(() =>
          shortcutOf(
            stateOf(model, {
              shells: noShells,
              clientSettings: AsyncResult.initial(),
              config: AsyncResult.initial(),
              environmentConfigs: noShells,
            }),
            keybindings,
            press(key, { meta: true, shift: true }),
            "bubble",
            { rightPanel: emptyStore("rightPanel"), terminal: emptyStore("terminal") },
          ),
        );
      const draft = yield* appStory(AppRoute.Draft({ params: { draftId: DraftId.make("d1") } }));
      assert.deepStrictEqual(
        pressOn(draft.model, "l"),
        AppMessage.PressedShortcut({ command: "chat.newLocal" }),
      );
      assert.deepStrictEqual(
        pressOn(draft.model, "p"),
        AppMessage.PressedShortcut({ command: "commandPalette.toggle" }),
      );
      const home = yield* appStory(AppRoute.Home());
      assert.isUndefined(pressOn(home.model, "l"));

      // The open palette's own keys read the page under it.
      const pin = compileResolvedKeybindingsConfig([
        { key: "mod+shift+i", command: "thread.pin", when: "draftThreadRoute" },
      ]);
      const inPalette = (draftThreadRoute: boolean) =>
        onMac(() =>
          paletteShortcut(press("i", { meta: true, shift: true }), pin, [], draftThreadRoute),
        );
      assert.strictEqual(inPalette(true), "thread.pin");
      assert.isNull(inPalette(false));
    }),
  );
});

describe("homeEnvironmentOf", () => {
  const entry = (id: string, extra: { host?: boolean; primary?: boolean } = {}) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    primary: extra.primary ?? false,
    ...(extra.host === undefined ? {} : { host: extra.host }),
    phase: "connected",
    error: null,
    address: null,
  });

  it("with Local off, shortcuts follow this computer's service ahead of another machine, as apps/web (#53884)", () => {
    const home = (environments: ReadonlyArray<ReturnType<typeof entry>>) =>
      Option.getOrNull(homeEnvironmentOf({ environments }));
    assert.strictEqual(home([entry("remote"), entry("host", { host: true })]), "host");
    assert.strictEqual(
      home([entry("remote"), { ...entry("host", { host: true }), phase: "connecting" }]),
      "remote",
    );
    assert.strictEqual(
      home([entry("host", { host: true }), entry("primary", { primary: true })]),
      "primary",
    );
  });
});
