import { act } from "react";
import { createRoot } from "react-dom/client";
import type { KeyboardEventData } from "react-native-keyboard-controller";
import { expect, it, vi } from "vite-plus/test";

const listeners = vi.hoisted(() => new Map<string, Set<(event: KeyboardEventData) => void>>());

// Exercises the real library module (whose cache the hook seeds from) with only its native
// bindings replaced, the same way keyboardControllerState.test.tsx does.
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

// The hook imports the package root, which Vite resolves differently from Metro; serve it the
// real src module and the mocked bindings.
vi.mock("react-native-keyboard-controller", async () => {
  const module = await import("react-native-keyboard-controller/src/module");
  const bindings = await import("react-native-keyboard-controller/src/bindings");
  return { KeyboardController: module.KeyboardController, KeyboardEvents: bindings.KeyboardEvents };
});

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

// The keyboard state lives at module scope; every test starts and ends hidden.
function setup() {
  emit("keyboardDidHide", 0);
  return { [Symbol.dispose]: () => emit("keyboardDidHide", 0) };
}

function KeyboardShowing() {
  const showing = useSoftKeyboardShowing();
  return <output>{showing ? "shown" : "hidden"}</output>;
}

function renderKeyboardShowing() {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<KeyboardShowing />));
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
    [Symbol.dispose]: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

// Android's repair paths emit keyboardDidShow with no keyboardWillShow (nonanimated IME inset
// changes, attach-time sync after a relaunch).
it("reports the keyboard shown after a repair emits keyboardDidShow alone", () => {
  using _keyboard = setup();
  using screen = renderKeyboardShowing();

  emit("keyboardDidShow", 376);

  expect({
    library: KeyboardController.isVisible(),
    rendered: screen.container.textContent,
  }).toEqual({ library: true, rendered: "shown" });
});

// The stuck-relaunch poison: willShow for a show that is cancelled before it animates, so no
// keyboardWillHide ever follows - only the repair did-events do.
it("follows the repair events after a keyboardWillShow whose hide never ran", () => {
  using _keyboard = setup();
  using screen = renderKeyboardShowing();

  emit("keyboardWillShow", 376);
  expect(screen.container.textContent).toBe("shown");

  emit("keyboardDidShow", 376);
  emit("keyboardDidHide", 0);
  expect(screen.container.textContent).toBe("hidden");
});

// Each subscriber registers its own listeners, so unmounting one must not detach the others.
it("keeps multiple subscribers in sync and survives one unmounting", () => {
  using _keyboard = setup();
  using first = renderKeyboardShowing();
  using second = renderKeyboardShowing();

  emit("keyboardWillShow", 100);
  expect(first.container.textContent).toBe("shown");
  expect(second.container.textContent).toBe("shown");

  first.unmount();

  emit("keyboardDidHide", 0);
  expect(second.container.textContent).toBe("hidden");
});
