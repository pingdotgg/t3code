import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useInterruptedComposerFocus } from "./use-interrupted-composer-focus";

const native = vi.hoisted(() => ({
  state: "active",
  listeners: new Set<(state: string) => void>(),
  routes: new Map<string, () => void>(),
  top: "Thread",
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    get currentState() {
      return native.state;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
}));

vi.mock("@react-navigation/native", () => {
  const navigation = {
    isFocused: () => native.top === "Thread",
    getState: () => ({ index: 0, routes: [{ name: native.top }] }),
    addListener: (event: string, listener: () => void) => {
      native.routes.set(event, listener);
      return () => native.routes.delete(event);
    },
  };
  return { useNavigation: () => navigation };
});

function setAppState(state: string) {
  native.state = state;
  native.listeners.forEach((listener) => listener(state));
}

function setup() {
  vi.useFakeTimers();
  native.state = "active";
  native.top = "Thread";
  const root = createRoot(document.createElement("div"));
  const focus = vi.fn();
  const onBlur = vi.fn();
  const editorRef = { current: { focus } };
  let handlers!: ReturnType<typeof useInterruptedComposerFocus>;
  function Probe({ draftKey }: { draftKey: string }) {
    const current = useInterruptedComposerFocus({ draftKey, hidden: false, editorRef, onBlur });
    useLayoutEffect(() => {
      handlers = current;
    });
    return null;
  }
  const render = (draftKey = "draft") => act(() => root.render(<Probe draftKey={draftKey} />));
  render();
  return {
    focus,
    onBlur,
    render,
    begin: () => act(() => handlers.onFocus()),
    blur: () => act(() => handlers.onBlur()),
    frame: () => act(() => vi.advanceTimersToNextFrame()),
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.useRealTimers();
    },
  };
}

it("holds an expanded editor through transient inactivity and restores the same draft", () => {
  using editor = setup();
  editor.begin();
  editor.blur();
  setAppState("inactive");
  editor.frame();
  expect(editor.onBlur).not.toHaveBeenCalled();
  expect(editor.focus).not.toHaveBeenCalled();
  setAppState("active");
  editor.frame();
  expect(editor.focus).toHaveBeenCalledOnce();

  editor.begin();
  editor.blur();
  editor.frame();
  expect(editor.onBlur).toHaveBeenCalledOnce();
});

it("restores after a usage sheet gesture finishes before the chat regains focus", () => {
  using editor = setup();
  editor.begin();
  native.top = "ThreadUsageLimits";
  editor.blur();
  editor.frame();
  expect(editor.onBlur).not.toHaveBeenCalled();
  native.routes.get("finishTransitioning")?.();
  editor.frame();
  expect(editor.focus).not.toHaveBeenCalled();
  native.top = "Thread";
  native.routes.get("focus")?.();
  editor.frame();
  expect(editor.focus).toHaveBeenCalledOnce();
});

it("remembers inactivity even when the app returns before the blur frame", () => {
  using editor = setup();
  editor.begin();
  editor.blur();
  setAppState("inactive");
  setAppState("active");
  editor.frame();
  expect(editor.onBlur).not.toHaveBeenCalled();
  expect(editor.focus).toHaveBeenCalledOnce();
});

it("releases interrupted focus on backgrounding or when the draft changes", () => {
  using editor = setup();
  editor.begin();
  setAppState("inactive");
  editor.blur();
  editor.frame();
  setAppState("background");
  setAppState("active");
  editor.frame();
  expect(editor.onBlur).toHaveBeenCalledOnce();
  expect(editor.focus).not.toHaveBeenCalled();

  editor.begin();
  setAppState("inactive");
  editor.blur();
  editor.frame();
  editor.render("another-draft");
  setAppState("active");
  editor.frame();
  expect(editor.focus).not.toHaveBeenCalled();
  expect(editor.onBlur).toHaveBeenCalledTimes(2);
});
