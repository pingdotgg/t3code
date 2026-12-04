import {
  NavigationContext,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import { EnvironmentId, TextGenerationError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  alerts: [] as Array<string>,
  respond: (_result: unknown) => {},
}));

vi.mock("@react-navigation/native", async () => {
  const { createRequire } = await import("node:module");
  const { realpathSync } = await import("node:fs");
  const require = createRequire(import.meta.url);
  const nativeRequire = createRequire(
    realpathSync(require.resolve("@react-navigation/native/package.json")),
  );
  // Use the shipped focus hook without importing the React Native view layer.
  const { NavigationContext, useFocusEffect }: typeof import("@react-navigation/native") =
    nativeRequire("@react-navigation/core");
  return { NavigationContext, useFocusEffect };
});
vi.mock("gt-react-native", () => ({
  useGT: () => () => "text",
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (_title: string, message: string) => state.alerts.push(message),
}));
vi.mock("../../i18n/messages", () => ({ m: () => "" }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { promptImprovement: true } },
  }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { improvePrompt: {} } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => () =>
    new Promise((resolve) => {
      state.respond = resolve;
    }),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    subscribe: (_atom: unknown, listener: () => void) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
  },
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsAtom: {},
  getComposerDraftSnapshot: () => ({ text: "fix it" }),
  setComposerDraftText: () => {},
}));
vi.mock("../voice-input/ComposerDictationControl", () => ({
  VoiceActionButton: (props: { onPress: () => void }) => (
    <button type="button" onClick={props.onPress} />
  ),
}));

import { ComposerImprovePromptButton } from "./ComposerImprovePromptButton";

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.listeners.clear();
  state.alerts = [];
  const blurListeners = new Set<() => void>();
  const navigation = {
    isFocused: () => true,
    addListener: (event: string, listener: () => void) => {
      if (event !== "blur") return () => {};
      blurListeners.add(listener);
      return () => blurListeners.delete(listener);
    },
  } as unknown as NavigationProp<ParamListBase>;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <NavigationContext.Provider value={navigation}>
        <ComposerImprovePromptButton
          environmentId={EnvironmentId.make("mac")}
          draftKey="thread-a"
          disabled={false}
          onReplaced={() => {}}
        />
      </NavigationContext.Provider>,
    ),
  );
  return {
    press: () => act(() => container.querySelector("button")!.click()),
    blur: () =>
      act(() => {
        for (const listener of blurListeners) listener();
      }),
    fail: () =>
      act(async () => {
        state.respond(
          AsyncResult.failure(
            Cause.fail(
              new TextGenerationError({ operation: "generateImprovedPrompt", detail: "No model." }),
            ),
          ),
        );
      }),
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("alerts about a failed rewrite while its thread is on screen", async () => {
  using screen = setup();
  screen.press();
  expect(state.listeners.size).toBe(1);
  await screen.fail();
  expect(state.alerts).toEqual(["No model."]);
  expect(state.listeners.size).toBe(0);
});

it("drops a failed rewrite after another thread is pushed over this one", async () => {
  using screen = setup();
  screen.press();
  screen.blur();
  expect(state.listeners.size).toBe(0);
  await screen.fail();
  expect(state.alerts).toEqual([]);
});
