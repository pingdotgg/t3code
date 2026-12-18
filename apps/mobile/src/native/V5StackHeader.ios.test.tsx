import type { NativeStackHeaderItem } from "@react-navigation/native-stack";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { StackHeaderConfigProps } from "react-native-screens";
import { expect, it, vi } from "vite-plus/test";

const bridge = vi.hoisted(() => ({ ios: undefined as StackHeaderConfigProps["ios"] }));

vi.mock("react-native", () => ({ StyleSheet: { flatten: (style: unknown) => style } }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardController: { dismiss: vi.fn() },
  useKeyboardState: () => false,
}));
vi.mock("../lib/useMobileNavigationTheme", () => ({
  useMobileNavigationTheme: () => ({ colors: { card: "white" } }),
}));
vi.mock("./native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeLayoutMetrics: () => null,
}));
vi.mock("react-native-screens", () => ({
  Stack: {
    HeaderConfig: ({ ios }: StackHeaderConfigProps) => {
      bridge.ios = ios;
      return null;
    },
  },
}));

import { V5StackHeader } from "./V5StackHeader.ios";

it.each(["leadingItems", "trailingItems", "toolbarItems"] as const)(
  "updates native enabled state after permissions change in %s",
  (placement) => {
    bridge.ios = undefined;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(document.createElement("div"));
    const onPress = () => {};
    try {
      for (const disabled of [true, false, undefined, true]) {
        const items: NativeStackHeaderItem[] = [
          { type: "button", label: "Files", disabled, onPress },
          {
            type: "menu",
            label: "Terminal",
            disabled,
            menu: { items: [{ type: "action", label: "Open terminal", onPress }] },
          },
        ];
        act(() =>
          root.render(
            <V5StackHeader
              canGoBack={false}
              options={{
                unstable_headerLeftItems: () => (placement === "leadingItems" ? items : []),
                unstable_headerRightItems: () => (placement === "trailingItems" ? items : []),
                unstable_headerToolbarItems: () => (placement === "toolbarItems" ? items : []),
              }}
            />,
          ),
        );
        const nativeItems = (bridge.ios as StackHeaderConfigProps["ios"])?.[placement];
        expect(nativeItems).toHaveLength(2);
        for (const item of nativeItems ?? []) {
          if (item.type !== "item" || "render" in item)
            throw new Error("Expected a native bar item");
          // RNSHeaderContentFactory sets UIBarButtonItem.enabled to !item.disabled.
          expect(!item.disabled).toBe(!disabled);
        }
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it("prefers accessibilityLabel over label for button and menu items while keeping menu.title", () => {
  bridge.ios = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onPress = () => {};
  try {
    const items: NativeStackHeaderItem[] = [
      {
        type: "button",
        label: "Side chats",
        accessibilityLabel: "1 side chat, needs approval",
        tintColor: "#f59e0b",
        sharesBackground: false,
        onPress,
      },
      {
        type: "menu",
        label: "Side chats",
        accessibilityLabel: "2 side chats, needs approval",
        tintColor: "#f59e0b",
        sharesBackground: false,
        menu: {
          title: "Side chats",
          items: [{ type: "action", label: "Fix mobile build", onPress }],
        },
      },
      {
        type: "menu",
        label: "Git",
        sharesBackground: true,
        menu: {
          title: "Git",
          items: [{ type: "action", label: "Commit", onPress }],
        },
      },
    ];
    act(() =>
      root.render(
        <V5StackHeader
          canGoBack={false}
          options={{
            unstable_headerRightItems: () => items,
          }}
        />,
      ),
    );
    const nativeItems = (bridge.ios as StackHeaderConfigProps["ios"])?.trailingItems ?? [];
    expect(nativeItems).toHaveLength(3);
    const [buttonItem, menuItem, fallbackMenu] = nativeItems;
    if (
      !buttonItem ||
      buttonItem.type !== "item" ||
      "render" in buttonItem ||
      !menuItem ||
      menuItem.type !== "item" ||
      "render" in menuItem ||
      !fallbackMenu ||
      fallbackMenu.type !== "item" ||
      "render" in fallbackMenu
    ) {
      throw new Error("Expected native bar items");
    }
    expect(buttonItem.title).toBe("1 side chat, needs approval");
    expect(buttonItem.tintColor).toBe("#f59e0b");
    expect(buttonItem.hidesSharedBackground).toBe(true);
    expect(menuItem.title).toBe("2 side chats, needs approval");
    expect(menuItem.tintColor).toBe("#f59e0b");
    expect(menuItem.hidesSharedBackground).toBe(true);
    expect(menuItem.menu?.title).toBe("Side chats");
    expect(fallbackMenu.title).toBe("Git");
    expect(fallbackMenu.hidesSharedBackground).toBeUndefined();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
