import { describe, expect, it } from "vite-plus/test";
import type { NavigationAction, NavigationFilter } from "app-t3uikit";

import {
  encodeNavigationBarItems,
  type HeaderMenu,
  sameAction,
  sameFilter,
} from "./navigationBar.logic.ts";

const noop = () => {};

const gitMenu: HeaderMenu = {
  id: "git",
  title: "Git",
  icon: "point.topleft.down.curvedto.point.bottomright.up",
  items: [{ id: "git:open", title: "Open Git", icon: "arrow.triangle.branch", onPress: noop }],
};

const terminalMenu: HeaderMenu = {
  id: "terminal",
  title: "Terminal",
  icon: "terminal",
  items: [{ id: "terminal:open", title: "Open Terminal", icon: "terminal", onPress: noop }],
};

describe("encodeNavigationBarItems", () => {
  it("places a pinned 1-tap Side chats action and a pinned 2+ menu in the exact same pre-tool-group slot on horizontal bars", () => {
    const single = encodeNavigationBarItems({
      platformOs: "ios",
      actions: [
        { id: "files", title: "Files", systemImage: "folder" },
        {
          id: "side-chats",
          title: "Side chats",
          systemImage: "bubble.left.and.bubble.right",
          tintColor: "#f59e0b",
          accessibilityLabel: "Side chats, 1 needs attention",
          pinOutsideDuoMore: true,
        },
      ],
      menus: [gitMenu, terminalMenu],
    });

    const multiple = encodeNavigationBarItems({
      platformOs: "ios",
      actions: [{ id: "files", title: "Files", systemImage: "folder" }],
      menus: [
        gitMenu,
        terminalMenu,
        {
          id: "side-chats",
          title: "Side chats",
          icon: "bubble.left.and.bubble.right",
          androidInline: true,
          tintColor: "#f59e0b",
          accessibilityLabel: "Side chats, 2 need attention",
          pinOutsideDuoMore: true,
          items: [
            { id: "side:1", title: "Fix auth", icon: "bubble.left", onPress: noop },
            { id: "side:2", title: "Check logs", icon: "bubble.left", onPress: noop },
          ],
        },
      ],
    });

    expect(single.effectiveActions.map((action) => action.id)).toEqual([
      "side-chats",
      "files",
      "__menu__:git",
      "__menu__:terminal",
    ]);
    expect(multiple.effectiveActions.map((action) => action.id)).toEqual([
      "__menu__:side-chats",
      "files",
      "__menu__:git",
      "__menu__:terminal",
    ]);
    expect(single.effectiveActions[0]).toMatchObject({
      id: "side-chats",
      tintColor: "#f59e0b",
      accessibilityLabel: "Side chats, 1 needs attention",
      pinOutsideDuoMore: true,
    });
    expect(multiple.effectiveActions[0]).toMatchObject({
      id: "__menu__:side-chats",
      title: "Side chats",
      systemImage: "bubble.left.and.bubble.right",
      tintColor: "#f59e0b",
      accessibilityLabel: "Side chats, 2 need attention",
      pinOutsideDuoMore: true,
    });
  });

  it("keeps pinned actions and pinned inline menus before regular items when menusFirst is true", () => {
    const single = encodeNavigationBarItems({
      platformOs: "ios",
      menusFirst: true,
      actions: [
        { id: "files", title: "Files", systemImage: "folder" },
        {
          id: "side-chats",
          title: "Side chats",
          systemImage: "bubble.left.and.bubble.right",
          pinOutsideDuoMore: true,
        },
      ],
      menus: [gitMenu],
    });

    const multiple = encodeNavigationBarItems({
      platformOs: "ios",
      menusFirst: true,
      actions: [{ id: "files", title: "Files", systemImage: "folder" }],
      menus: [
        gitMenu,
        {
          id: "side-chats",
          title: "Side chats",
          icon: "bubble.left.and.bubble.right",
          pinOutsideDuoMore: true,
          items: [{ id: "side:1", title: "Fix auth", icon: "bubble.left", onPress: noop }],
        },
      ],
    });

    expect(single.effectiveActions.map((action) => action.id)).toEqual([
      "side-chats",
      "__menu__:git",
      "files",
    ]);
    expect(multiple.effectiveActions.map((action) => action.id)).toEqual([
      "__menu__:side-chats",
      "__menu__:git",
      "files",
    ]);
  });

  it("encodes only androidInline menus as inline actions on Android without duplicating git or terminal menus", () => {
    const encoded = encodeNavigationBarItems({
      platformOs: "android",
      actions: [
        { id: "files", title: "Files", systemImage: "folder" },
        { id: "git", title: "Git", systemImage: "arrow.triangle.branch" },
        { id: "terminal", title: "Terminal", systemImage: "terminal" },
      ],
      menus: [
        gitMenu,
        terminalMenu,
        {
          id: "side-chats",
          title: "Side chats",
          icon: "bubble.left.and.bubble.right",
          androidInline: true,
          tintColor: "#f59e0b",
          accessibilityLabel: "Side chats, 2 open",
          pinOutsideDuoMore: true,
          items: [
            { id: "side:1", title: "Fix auth", icon: "bubble.left", onPress: noop },
            { id: "side:2", title: "Check logs", icon: "bubble.left", onPress: noop },
          ],
        },
      ],
    });

    expect(encoded.effectiveActions.map((action) => action.id)).toEqual([
      "__menu__:side-chats",
      "files",
      "git",
      "terminal",
    ]);
    expect(encoded.effectiveActions[0]).toMatchObject({
      id: "__menu__:side-chats",
      tintColor: "#f59e0b",
      accessibilityLabel: "Side chats, 2 open",
      pinOutsideDuoMore: true,
    });
    expect(encoded.effectiveMenuItems.map((item) => item.id)).toEqual([
      "__menu__:side-chats:side:1",
      "__menu__:side-chats:side:2",
      "git:open",
      "terminal:open",
    ]);
    expect(encoded.effectiveMenuTitle).toBe("Git");
  });

  it("omits any pinned action or menu encoding when Side chats are absent", () => {
    const iosEncoded = encodeNavigationBarItems({
      platformOs: "ios",
      actions: [{ id: "files", title: "Files", systemImage: "folder" }],
      menus: [gitMenu, terminalMenu],
    });

    expect(iosEncoded.effectiveActions.map((action) => action.id)).toEqual([
      "files",
      "__menu__:git",
      "__menu__:terminal",
    ]);
    expect(iosEncoded.effectiveActions.some((action) => "pinOutsideDuoMore" in action)).toBe(false);

    const androidEncoded = encodeNavigationBarItems({
      platformOs: "android",
      actions: [
        { id: "files", title: "Files", systemImage: "folder" },
        { id: "git", title: "Git", systemImage: "arrow.triangle.branch" },
      ],
      menus: [gitMenu, terminalMenu],
    });

    expect(androidEncoded.effectiveActions.map((action) => action.id)).toEqual(["files", "git"]);
    expect(androidEncoded.effectiveMenuItems.map((item) => item.id)).toEqual([
      "git:open",
      "terminal:open",
    ]);
    expect(androidEncoded.effectiveMenuTitle).toBe("Git");
  });

  it("detects tintColor, accessibilityLabel, pinOutsideDuoMore, destructive, and disabled changes in equality checks", () => {
    const baseAction: NavigationAction = {
      id: "side-chats",
      title: "Side chats",
      systemImage: "bubble.left.and.bubble.right",
      pinOutsideDuoMore: true,
    };
    expect(sameAction(baseAction, { ...baseAction })).toBe(true);
    expect(sameAction(baseAction, { ...baseAction, tintColor: "#f59e0b" })).toBe(false);
    expect(sameAction(baseAction, { ...baseAction, accessibilityLabel: "Side chats, 2" })).toBe(
      false,
    );
    expect(sameAction(baseAction, { ...baseAction, pinOutsideDuoMore: false })).toBe(false);

    const baseFilter: NavigationFilter = {
      id: "delete",
      title: "Delete side chat",
      group: "danger",
      on: false,
      systemImage: "trash",
      destructive: false,
      disabled: false,
    };
    expect(sameFilter(baseFilter, { ...baseFilter })).toBe(true);
    expect(sameFilter(baseFilter, { ...baseFilter, destructive: true })).toBe(false);
    expect(sameFilter(baseFilter, { ...baseFilter, disabled: true })).toBe(false);
  });
});
