import * as NodeModule from "node:module";
import { act, createContext, createElement, type ReactNode } from "react";
import type { ColorValue } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type AppliedOptions = Record<string, unknown>;

const harness = vi.hoisted(() => ({
  calls: [] as AppliedOptions[],
}));

vi.mock("@react-navigation/native", async () => {
  const { createContext: makeContext } = await vi.importActual<typeof import("react")>("react");
  const navigation = {
    setOptions(options: AppliedOptions) {
      harness.calls.push(options);
    },
  };
  return {
    NavigationContext: makeContext<typeof navigation | undefined>(navigation),
    NavigationRouteContext: makeContext(undefined),
  };
});

import {
  NativeStackScreenOptions,
  optionsEqual,
  type AppNativeStackNavigationOptions,
} from "./StackHeader";
import { NativeWorkspaceTabActivityContext } from "./v5-workspace-context";

const { createRoot } = NodeModule.createRequire(import.meta.url)("react-dom/client") as {
  createRoot(container: Element): {
    render(children: ReactNode): void;
    unmount(): void;
  };
};

let root: ReturnType<typeof createRoot>;

function renderElement(element: ReactNode) {
  act(() => {
    root.render(element);
  });
}

function makeThrowingOwnerElement(
  type: string | ((props: Record<string, unknown>) => ReactNode),
  props: Record<string, unknown>,
  key?: string,
) {
  const element = { ...createElement(type, key === undefined ? props : { ...props, key }) };
  Object.defineProperty(element, "_owner", {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error("should not read _owner fiber");
    },
  });
  return element;
}

beforeEach(() => {
  harness.calls = [];
  const doc = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: EventTarget });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(container as unknown as HTMLElement);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  vi.unstubAllGlobals();
});

describe("NativeStackScreenOptions", () => {
  it("skips setOptions when options and optionsVersion only recreate inline closures yet executes the newest closures", () => {
    const calls: Array<string> = [];
    const render = (label: string) =>
      renderElement(
        createElement(NativeStackScreenOptions, {
          optionsVersion: [
            {
              title: "Menu",
              items: [{ id: "open", onPress: () => calls.push(`menu:${label}`) }],
            },
          ],
          options: {
            title: "Workspace",
            headerTintColor: "#111111",
            unstable_headerRightItems: () => `right:${label}`,
            headerSearchBarOptions: {
              placeholder: "Search",
              onChangeText: (event) => calls.push(`search:${label}:${event.nativeEvent.text}`),
            },
          },
        }),
      );

    render("v1");
    expect(harness.calls).toHaveLength(1);
    const first = harness.calls[0]!;
    const rightWrapper = first.unstable_headerRightItems as () => string;
    const searchOptions = first.headerSearchBarOptions as {
      onChangeText: (event: { nativeEvent: { text: string } }) => void;
    };
    expect(rightWrapper()).toBe("right:v1");
    searchOptions.onChangeText({ nativeEvent: { text: "foo" } });
    expect(calls).toEqual(["search:v1:foo"]);

    calls.length = 0;
    render("v2");
    expect(harness.calls).toHaveLength(1);
    expect(rightWrapper()).toBe("right:v2");
    searchOptions.onChangeText({ nativeEvent: { text: "bar" } });
    expect(calls).toEqual(["search:v2:bar"]);
  });

  it("re-calls setOptions with a fresh wrapper identity when optionsVersion data changes", () => {
    const render = (versionLabel: string) =>
      renderElement(
        createElement(NativeStackScreenOptions, {
          optionsVersion: [{ id: versionLabel, onPress: () => versionLabel }],
          options: {
            unstable_headerRightItems: () => versionLabel,
          },
        }),
      );

    render("first");
    expect(harness.calls).toHaveLength(1);
    const firstWrapper = harness.calls[0]!.unstable_headerRightItems as () => string;
    expect(firstWrapper()).toBe("first");

    render("second");
    expect(harness.calls).toHaveLength(2);
    const secondWrapper = harness.calls[1]!.unstable_headerRightItems as () => string;
    expect(secondWrapper).not.toBe(firstWrapper);
    expect(secondWrapper()).toBe("second");
  });

  it("diffs React elements by type, key, and props without reading _owner", () => {
    const ComponentA = (_props: Record<string, unknown>) => null;
    const ComponentB = (_props: Record<string, unknown>) => null;

    const renderWith = (element: ReactNode) =>
      renderElement(
        createElement(NativeStackScreenOptions, {
          optionsVersion: [element],
          options: { title: "Screen" },
        }),
      );

    renderWith(makeThrowingOwnerElement(ComponentA, { label: "One", onPress: () => 1 }, "k1"));
    expect(harness.calls).toHaveLength(1);

    // Same type, key, props (with fresh inline closure) -> no re-apply, never reads _owner.
    renderWith(makeThrowingOwnerElement(ComponentA, { label: "One", onPress: () => 2 }, "k1"));
    expect(harness.calls).toHaveLength(1);

    // Prop change -> re-applies.
    renderWith(makeThrowingOwnerElement(ComponentA, { label: "Two", onPress: () => 2 }, "k1"));
    expect(harness.calls).toHaveLength(2);

    // Key change -> re-applies.
    renderWith(makeThrowingOwnerElement(ComponentA, { label: "Two", onPress: () => 2 }, "k2"));
    expect(harness.calls).toHaveLength(3);

    // Type change -> re-applies.
    renderWith(makeThrowingOwnerElement(ComponentB, { label: "Two", onPress: () => 2 }, "k2"));
    expect(harness.calls).toHaveLength(4);
  });

  it("treats mutable ref objects as equal and does not re-apply on ref changes", () => {
    const renderWithRef = (currentValue: unknown) =>
      renderElement(
        createElement(NativeStackScreenOptions, {
          options: {
            headerSearchBarOptions: {
              ref: { current: currentValue } as never,
              placeholder: "Find",
            },
          },
        }),
      );

    renderWithRef({ id: 1 });
    expect(harness.calls).toHaveLength(1);

    renderWithRef({ id: 2 });
    expect(harness.calls).toHaveLength(1);
  });

  it("updates installed closures while tabActive is false and reapplies when reactivated", () => {
    const render = (active: boolean, value: string) =>
      renderElement(
        createElement(
          NativeWorkspaceTabActivityContext,
          { value: { active, isActive: () => active } },
          createElement(NativeStackScreenOptions, {
            options: {
              title: "Tab",
              unstable_headerRightItems: () => value,
            },
          }),
        ),
      );

    render(true, "active-1");
    expect(harness.calls).toHaveLength(1);
    const firstWrapper = harness.calls[0]!.unstable_headerRightItems as () => string;
    expect(firstWrapper()).toBe("active-1");

    // Inactive tab must not call setOptions, but retained wrapper must see the new closure.
    render(false, "inactive-2");
    expect(harness.calls).toHaveLength(1);
    expect(firstWrapper()).toBe("inactive-2");

    // Reactivating must re-apply even when options match what was last sent while active.
    render(true, "inactive-2");
    expect(harness.calls).toHaveLength(2);
    const secondWrapper = harness.calls[1]!.unstable_headerRightItems as () => string;
    expect(secondWrapper).not.toBe(firstWrapper);
    expect(secondWrapper()).toBe("inactive-2");
  });

  it("stringifies non-string headerTintColor values while preserving string values", () => {
    const dynamicTint = { toString: () => "dynamic-tint" } as unknown as ColorValue;
    renderElement(
      createElement(NativeStackScreenOptions, {
        options: { headerTintColor: dynamicTint } satisfies AppNativeStackNavigationOptions,
      }),
    );
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]!.headerTintColor).toBe("dynamic-tint");
  });
});

describe("optionsEqual", () => {
  it("distinguishes { a: undefined } from {} and ignores key order", () => {
    expect(optionsEqual({ a: undefined }, {}, false)).toBe(false);
    expect(optionsEqual({}, { a: undefined }, false)).toBe(false);
    expect(optionsEqual({ a: undefined }, { a: undefined }, false)).toBe(true);
    expect(optionsEqual({ a: 1, b: 2 }, { b: 2, a: 1 }, false)).toBe(true);
    expect(optionsEqual({ a: 1, b: 2 }, { b: 2, a: 3 }, false)).toBe(false);
    expect(optionsEqual(Number.NaN, Number.NaN, false)).toBe(true);
  });

  it("compares functions leniently outside React/optionsVersion and by name+arity inside", () => {
    function alpha(a: number) {
      return a;
    }
    function beta(a: number) {
      return a;
    }
    function alphaTwo(a: number, b: number) {
      return a + b;
    }

    expect(optionsEqual(alpha, beta, false)).toBe(true);
    expect(optionsEqual(alpha, alphaTwo, false)).toBe(true);

    expect(optionsEqual(alpha, beta, true)).toBe(false);
    expect(optionsEqual({ onPress: () => 1 }, { onPress: () => 2 }, true)).toBe(true);
    expect(optionsEqual({ onPress: () => 1 }, { onPress: (_x: number) => 2 }, true)).toBe(false);
  });

  it("compares non-element React objects by identity", () => {
    const CtxA = createContext(1);
    const CtxB = createContext(1);
    expect(optionsEqual(CtxA, CtxA, false)).toBe(true);
    expect(optionsEqual(CtxA, CtxB, false)).toBe(false);
  });

  it("handles circular objects cleanly and resets cycle buffers on errors", () => {
    const a: Record<string, unknown> = { x: 1 };
    a.self = a;
    const b: Record<string, unknown> = { x: 1 };
    b.self = b;
    const c: Record<string, unknown> = { x: 2 };
    c.self = c;

    expect(optionsEqual(a, b, false)).toBe(true);
    expect(optionsEqual(a, c, false)).toBe(false);

    // Cycle of length 1 vs length 2 with same structure, and non-circular chain ending differently.
    const cycle2: Record<string, unknown> = { x: 1 };
    cycle2.self = { x: 1, self: cycle2 };
    expect(optionsEqual(a, cycle2, false)).toBe(true);

    let chain: Record<string, unknown> = { x: 99 };
    for (let i = 0; i < 12; i++) {
      chain = { x: 1, self: chain };
    }
    expect(optionsEqual(a, chain, false)).toBe(false);

    // Throwing getter at depth >= 8 must leave cycle buffers clean for subsequent calls.
    let throwing: Record<string, unknown> = {};
    Object.defineProperty(throwing, "boom", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    let safe: Record<string, unknown> = { boom: 1 };
    for (let i = 0; i < 10; i++) {
      throwing = { nested: throwing };
      safe = { nested: safe };
    }
    expect(() => optionsEqual(throwing, safe, false)).toThrow("boom");
    expect(optionsEqual(a, b, false)).toBe(true);
    expect(optionsEqual(a, c, false)).toBe(false);
  });
});
