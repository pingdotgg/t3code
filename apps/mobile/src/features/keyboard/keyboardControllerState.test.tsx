import { act } from "react";
import { createRoot } from "react-dom/client";
import type { KeyboardEventData } from "react-native-keyboard-controller";
import { expect, it, vi } from "vite-plus/test";

const listeners = vi.hoisted(() => new Map<string, Set<(event: KeyboardEventData) => void>>());

// Exercises the patched library source with only its native bindings replaced.
vi.mock("react-native-keyboard-controller/src/bindings", () => ({
  KeyboardEvents: {
    addListener: (name: string, listener: (event: KeyboardEventData) => void) => {
      const named = listeners.get(name) ?? new Set();
      named.add(listener);
      listeners.set(name, named);
      return { remove: () => named.delete(listener) };
    },
  },
  KeyboardControllerNative: { dismiss: () => {} },
}));
vi.mock("react-native-keyboard-controller", async () => ({
  KeyboardController: (await import("react-native-keyboard-controller/src/module"))
    .KeyboardController,
  KeyboardEvents: (await import("react-native-keyboard-controller/src/bindings")).KeyboardEvents,
}));

import { useKeyboardState } from "react-native-keyboard-controller/src/hooks/useKeyboardState";
import { KeyboardController } from "react-native-keyboard-controller/src/module";
import { useSoftKeyboardShowing } from "./useSoftKeyboardShowing";

function emit(name: string, height: number) {
  const event: KeyboardEventData = {
    height,
    duration: 0,
    timestamp: 1,
    target: 42,
    type: "default",
    appearance: "light",
  };
  act(() => {
    for (const listener of listeners.get(name) ?? []) listener(event);
  });
}

function KeyboardState() {
  const { isVisible, height } = useKeyboardState();
  return <output>{JSON.stringify({ isVisible, height })}</output>;
}

// The library keeps keyboard state at module scope; every test starts and ends hidden.
function setup() {
  emit("keyboardDidHide", 0);
  return { [Symbol.dispose]: () => emit("keyboardDidHide", 0) };
}

function renderKeyboardState() {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<KeyboardState />));
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

// Android's syncKeyboardPosition repairs a nonanimated IME inset change with
// keyboardDidHide then keyboardDidShow, and no keyboardWillShow.
it("reports the keyboard shown after Android repairs the IME inset without keyboardWillShow", () => {
  using _keyboard = setup();
  using screen = renderKeyboardState();

  emit("keyboardDidShow", 376);

  expect({
    isVisible: KeyboardController.isVisible(),
    height: KeyboardController.state().height,
    hook: JSON.parse(screen.container.textContent ?? ""),
  }).toEqual({ isVisible: true, height: 376, hook: { isVisible: true, height: 376 } });
});

function SoftKeyboardShowing() {
  return <output>{String(useSoftKeyboardShowing())}</output>;
}

function renderSoftKeyboardShowing() {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<SoftKeyboardShowing />));
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

// The Android tab bar and the compose button each hide while this reports the keyboard showing.
it("reports the soft keyboard hidden after Android repairs the IME inset without keyboardWillHide", () => {
  using _keyboard = setup();
  using tabBar = renderSoftKeyboardShowing();
  using composeButton = renderSoftKeyboardShowing();

  const shown = () => [tabBar.container.textContent, composeButton.container.textContent];

  emit("keyboardWillShow", 376);
  expect(shown()).toEqual(["true", "true"]);
  emit("keyboardDidHide", 0);
  expect(shown()).toEqual(["false", "false"]);
});
