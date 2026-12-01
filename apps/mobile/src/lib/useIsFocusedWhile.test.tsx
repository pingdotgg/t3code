import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const navigation = vi.hoisted(() => {
  const listeners = new Map<string, Set<() => void>>();
  return {
    focused: true,
    isFocused: () => navigation.focused,
    addListener: (event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
      return () => set.delete(listener);
    },
    emit: (event: string) => {
      for (const listener of listeners.get(event) ?? []) listener();
    },
  };
});
vi.mock("@react-navigation/native", () => ({ useNavigation: () => navigation }));

import { useIsFocusedOnReturn } from "./useIsFocusedWhile";

it("re-renders when focus returns but not when it leaves", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const seen: boolean[] = [];
  function Probe() {
    seen.push(useIsFocusedOnReturn());
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  expect(seen).toEqual([true]);

  act(() => {
    navigation.focused = false;
    navigation.emit("blur");
  });
  expect(seen).toEqual([true]);

  act(() => {
    navigation.focused = true;
    navigation.emit("focus");
  });
  expect(seen).toEqual([true, true]);
  act(() => root.unmount());
});
