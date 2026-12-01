import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const nativeInput = vi.hoisted(() => ({
  text: "",
  type: (_text: string) => {},
  submit: () => {},
}));
// Mirrors React Native's TextInput: a commit whose `value` differs from the last native text
// writes that value to the native field.
vi.mock("react-native", async () => {
  const { useLayoutEffect, useState } = await import("react");
  return {
    View: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Pressable: ({ children, onPress }: { children: React.ReactNode; onPress: () => void }) => (
      <button onClick={onPress}>{children}</button>
    ),
    TextInput: (props: {
      value: string;
      onChangeText: (text: string) => void;
      onSubmitEditing: () => void;
    }) => {
      const [lastNativeText, setLastNativeText] = useState(props.value);
      nativeInput.type = (text) => {
        nativeInput.text = text;
        props.onChangeText(text);
        setLastNativeText(text);
      };
      nativeInput.submit = props.onSubmitEditing;
      useLayoutEffect(() => {
        if (lastNativeText !== props.value) {
          nativeInput.text = props.value;
          setLastNativeText(props.value);
        }
      }, [lastNativeText, props.value]);
      return null;
    },
  };
});
vi.mock("./AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, mediumIconSize: 24 }),
}));

import { SearchField } from "./SearchField";

it("keeps typed text while late query commits catch up, and applies outside changes", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const emitted: string[] = [];
  let commitQuery: (query: string) => void = () => {};
  // The workspace header receives the query only after the slow screen commits.
  function LaggingHeader() {
    const [query, setQuery] = useState("");
    commitQuery = setQuery;
    const inputRef = useRef(null);
    return (
      <SearchField
        inputRef={inputRef}
        accessibilityLabel="Search threads"
        clearAccessibilityLabel="Clear search"
        placeholder="Search"
        value={query}
        onChangeText={(text) => emitted.push(text)}
      />
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<LaggingHeader />));
    for (const text of ["t", "te", "tes", "test"]) act(() => nativeInput.type(text));
    expect(nativeInput.text).toBe("test");
    for (const query of ["t", "tes", "test"]) {
      act(() => commitQuery(query));
      expect(nativeInput.text).toBe("test");
    }

    for (const text of ["tes", "te", "t", "", "x"]) act(() => nativeInput.type(text));
    for (const query of ["tes", "t", ""]) {
      act(() => commitQuery(query));
      expect(nativeInput.text).toBe("x");
    }
    act(() => commitQuery("x"));
    expect(nativeInput.text).toBe("x");

    act(() => commitQuery("saved"));
    expect(nativeInput.text).toBe("saved");
    act(() => container.querySelector("button")!.click());
    expect(nativeInput.text).toBe("");
    expect(emitted.at(-1)).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

it("submits the text it shows while the owner still holds an older query", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const submitted: string[] = [];
  function Field() {
    return (
      <SearchField
        inputRef={useRef(null)}
        accessibilityLabel="Search pull requests"
        clearAccessibilityLabel="Clear search"
        placeholder="Search"
        value="pull/12"
        onChangeText={() => {}}
        onSubmit={(text) => submitted.push(text)}
      />
    );
  }
  const root = createRoot(document.createElement("div"));
  try {
    act(() => root.render(<Field />));
    act(() => nativeInput.type("pull/123"));
    act(() => nativeInput.submit());
    expect(submitted).toEqual(["pull/123"]);
  } finally {
    act(() => root.unmount());
  }
});
