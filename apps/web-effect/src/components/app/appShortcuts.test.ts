import * as Story from "effect/ui/testing/Story";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { AppRoute, DraftId } from "../../routes.ts";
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

describe("App shortcuts", () => {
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

  it.effect(
    "the find shortcut leaves the pull request search alone behind a menu, as apps/web (#69401)",
    () =>
      Effect.gen(function* () {
        const keybindings = compileResolvedKeybindingsConfig([
          { key: "mod+f", command: "chat.find" },
        ]);
        const list = yield* appStory(AppRoute.PullRequests());
        const pressFind = () =>
          onMac(() =>
            shortcutOf(
              stateOf(list.model, {
                shells: noShells,
                clientSettings: AsyncResult.initial(),
                config: AsyncResult.initial(),
                environmentConfigs: noShells,
              }),
              keybindings,
              press("f", { meta: true }),
              "bubble",
              { rightPanel: emptyStore("rightPanel"), terminal: emptyStore("terminal") },
            ),
          );
        assert.deepStrictEqual(pressFind(), AppMessage.PressedShortcut({ command: "chat.find" }));
        // An open menu on screen keeps focus: the search behind it must not take it.
        const menu = { closest: () => null };
        const document = Object.getOwnPropertyDescriptor(globalThis, "document");
        Object.defineProperty(globalThis, "document", {
          value: { querySelectorAll: () => [menu], activeElement: null },
          configurable: true,
        });
        try {
          assert.isUndefined(pressFind());
        } finally {
          if (document) Object.defineProperty(globalThis, "document", document);
          else Reflect.deleteProperty(globalThis, "document");
        }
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
