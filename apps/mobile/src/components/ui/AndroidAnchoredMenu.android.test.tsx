import { act, createContext, useEffectEvent, useImperativeHandle, useLayoutEffect } from "react";
import type { ReactNode, Ref } from "react";
import type { MenuAction } from "@react-native-menu/menu";
import type { AccessibilityActionEvent, PressableProps } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { MenuPopupProps } from "./MenuPopup";

vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  ImpactFeedbackStyle: { Medium: "medium" },
}));
vi.mock("react-native", () => ({
  View: (props: {
    readonly children?: ReactNode;
    readonly importantForAccessibility?: string;
    readonly accessibilityElementsHidden?: boolean;
    readonly hitSlop?: number;
    readonly ref?: Ref<{
      measureInWindow: (
        measure: (x: number, y: number, width: number, height: number) => void,
      ) => void;
    }>;
    readonly onLayout?: () => void;
  }) => {
    useImperativeHandle(
      props.ref,
      () => ({ measureInWindow: (measure) => measure(0, 0, 320, 640) }),
      [],
    );
    const layout = useEffectEvent(() => props.onLayout?.());
    useLayoutEffect(() => layout(), []);
    return (
      <div
        data-important={props.importantForAccessibility}
        data-hidden={props.accessibilityElementsHidden ? "true" : undefined}
      >
        {props.children}
      </div>
    );
  },
  Pressable: (props: {
    readonly children?: ReactNode;
    readonly accessibilityRole?: string;
    readonly accessibilityLabel?: string;
    readonly accessibilityActions?: PressableProps["accessibilityActions"];
    readonly onAccessibilityAction?: PressableProps["onAccessibilityAction"];
    readonly accessibilityState?: { readonly selected?: boolean; readonly disabled?: boolean };
    readonly focusable?: boolean;
    readonly hitSlop?: number;
    readonly onLongPress?: () => void;
    readonly onPress?: () => void;
  }) => (
    <button
      type="button"
      data-role={props.accessibilityRole}
      data-label={props.accessibilityLabel}
      data-actions={JSON.stringify(props.accessibilityActions)}
      data-selected={props.accessibilityState?.selected ? "true" : undefined}
      data-focusable={props.focusable !== undefined ? String(props.focusable) : undefined}
      data-hitslop={props.hitSlop !== undefined ? String(props.hitSlop) : undefined}
      onClick={props.onPress}
      onContextMenu={props.onLongPress}
      onKeyDown={(event) =>
        props.onAccessibilityAction?.({
          nativeEvent: { actionName: event.key },
        } as AccessibilityActionEvent)
      }
    >
      {props.children}
    </button>
  ),
  ScrollView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-keyboard-controller", () => ({
  useKeyboardState: () => false,
}));
vi.mock("../../lib/backHandler", () => ({
  useHardwareBack: () => {},
}));
vi.mock("../../native/window-hinge-context", () => ({
  WindowHingeContext: createContext(null),
}));
vi.mock("./useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1, menuWidth: 200, menuItemHeight: 48 }),
}));
vi.mock("./MenuPopup", () => ({
  MenuPopup: (props: MenuPopupProps) => {
    const renderActions = (items: MenuPopupProps["actions"]): ReactNode =>
      items.map((action) =>
        action.displayInline && action.subactions?.length ? (
          <div key={action.id ?? action.title} data-inline={action.preferredElementSize ?? "true"}>
            {renderActions(action.subactions)}
          </div>
        ) : (
          <button
            type="button"
            key={action.id}
            disabled={action.attributes?.disabled}
            onClick={() => props.onPress(action)}
          >
            {action.title}
          </button>
        ),
      );
    return (
      <>
        {props.parent ? (
          <button type="button" onClick={props.onBack}>
            {props.parent.title}
          </button>
        ) : null}
        {renderActions(props.actions)}
      </>
    );
  },
}));

import { Pressable, View } from "react-native";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import { Menu } from "./Menu.android";
import { OverlayPortal, OverlayPortalHost, OverlayPortalScope } from "./OverlayPortal";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it("renders a sheet's overlays in the sheet instead of the root host", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <>
        <OverlayPortal>Root menu</OverlayPortal>
        <section data-surface="root">
          <OverlayPortalHost />
        </section>
        <section data-surface="sheet">
          <OverlayPortalScope>
            <OverlayPortal>Sheet menu</OverlayPortal>
          </OverlayPortalScope>
        </section>
      </>,
    ),
  );

  expect(container.querySelector('[data-surface="root"]')?.textContent).toBe("Root menu");
  expect(container.querySelector('[data-surface="sheet"]')?.textContent).toBe("Sheet menu");
});

it("lifts trigger accessibility props onto the single outer button and hides inner trigger descendants", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <AndroidAnchoredMenu actions={[{ id: "open", title: "Open" }]} title="Fallback">
        <View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Filter by state"
            accessibilityState={{ selected: true }}
          >
            <span>Open</span>
          </Pressable>
        </View>
      </AndroidAnchoredMenu>,
    ),
  );

  const outer = container.firstElementChild as HTMLElement | null;
  expect(outer?.getAttribute("data-role")).toBe("button");
  expect(outer?.getAttribute("data-label")).toBe("Filter by state");
  expect(outer?.getAttribute("data-selected")).toBe("true");
  const innerHidden = outer?.firstElementChild as HTMLElement | null;
  expect(innerHidden?.getAttribute("data-important")).toBe("no-hide-descendants");
  expect(innerHidden?.getAttribute("data-hidden")).toBe("true");
  const innerButton = innerHidden?.querySelector("button");
  expect(innerButton?.getAttribute("data-role")).toBeNull();
  expect(innerButton?.getAttribute("data-label")).toBeNull();
  expect(innerButton?.getAttribute("data-focusable")).toBe("false");
});

it("resolves missing accessibility fields past hitSlop wrappers and across sibling child arrays", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <AndroidAnchoredMenu actions={[{ id: "open", title: "Open" }]}>
        <View hitSlop={8}>
          <span>Icon</span>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Filter by state"
            accessibilityState={{ selected: true }}
          >
            <span>Open</span>
          </Pressable>
        </View>
      </AndroidAnchoredMenu>,
    ),
  );

  const outer = container.firstElementChild as HTMLElement | null;
  expect(outer?.getAttribute("data-label")).toBe("Filter by state");
  expect(outer?.getAttribute("data-selected")).toBe("true");
  expect(outer?.getAttribute("data-hitslop")).toBe("8");
  const innerButton = outer?.firstElementChild?.querySelector("button");
  expect(innerButton?.getAttribute("data-role")).toBeNull();
  expect(innerButton?.getAttribute("data-label")).toBeNull();
});

it("shows current permissions in an open submenu and returns to the remaining choices", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  const git: MenuAction = { id: "git", title: "Git" };
  const terminal = (disabled: boolean): MenuAction => ({
    id: "terminal",
    title: "Terminal",
    subactions: [{ id: "new", title: "New terminal", attributes: { disabled } }],
  });
  const render = (actions: MenuAction[]) =>
    act(() =>
      root.render(
        <>
          <AndroidAnchoredMenu actions={actions}>
            {(open) => <Pressable onPress={open}>More actions</Pressable>}
          </AndroidAnchoredMenu>
          <OverlayPortalHost />
        </>,
      ),
    );
  const button = (title: string) => {
    const match = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === title,
    );
    expect(match).toBeDefined();
    return match!;
  };
  const click = (title: string) => act(() => button(title).click());

  render([git, terminal(false)]);
  click("More actions");
  click("Terminal");
  expect(button("New terminal").disabled).toBe(false);

  render([git, terminal(true)]);
  expect(button("New terminal").disabled).toBe(true);
  click("Terminal");
  expect(button("Git").disabled).toBe(false);

  click("Terminal");
  render([git]);
  expect(button("Git").disabled).toBe(false);
  expect(container.textContent).not.toContain("New terminal");
});

it.each([false, true])(
  "opens the long-press menu from accessibility with existing actions: %s",
  (existingActions) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    roots.push(root);

    const onPress = vi.fn();
    const onAccessibilityAction = vi.fn();
    const onPressAction = vi.fn();
    const rowAction = { name: "openPullRequests", label: "Pull requests" };
    act(() =>
      root.render(
        <>
          <Menu
            actions={[{ id: "rename", title: "Rename" }]}
            longPressAccessibilityLabel="More actions"
            onPressAction={onPressAction}
            shouldOpenOnLongPress
          >
            <Pressable
              onPress={onPress}
              {...(existingActions
                ? { accessibilityActions: [rowAction], onAccessibilityAction }
                : {})}
            >
              Thread
            </Pressable>
          </Menu>
          <OverlayPortalHost />
        </>,
      ),
    );

    const trigger = container.querySelector("button")!;
    expect(JSON.parse(trigger.dataset.actions ?? "[]")).toEqual([
      ...(existingActions ? [rowAction] : []),
      { name: "openMenu", label: "More actions" },
    ]);
    const selectAccessibilityAction = (name: string) =>
      act(() => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));

    act(() => trigger.click());
    expect(onPress).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Rename");

    if (existingActions) {
      selectAccessibilityAction(rowAction.name);
      expect(onAccessibilityAction).toHaveBeenCalledWith({
        nativeEvent: { actionName: rowAction.name },
      });
      expect(container.textContent).not.toContain("Rename");
    }

    selectAccessibilityAction("openMenu");
    expect(onPress).toHaveBeenCalledOnce();
    expect(onAccessibilityAction).toHaveBeenCalledTimes(existingActions ? 1 : 0);
    const rename = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === "Rename",
    );
    expect(rename).toBeDefined();
    act(() => rename!.click());
    expect(onPressAction).toHaveBeenCalledWith({ nativeEvent: { event: "rename" } });
    expect(container.textContent).not.toContain("Rename");

    act(() => trigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(container.textContent).toContain("Rename");
    expect(onPress).toHaveBeenCalledOnce();
  },
);

it("reports expanded state and keeps multi-select actions open", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onPressAction = vi.fn();

  act(() =>
    root.render(
      <>
        <AndroidAnchoredMenu
          actions={[
            { id: "toggle", title: "Toggle" },
            { id: "done", title: "Done" },
          ]}
          keepOpen={(action) => action.id === "toggle"}
          onPressAction={onPressAction}
        >
          {(open, expanded) => (
            <Pressable accessibilityLabel="Scope" onPress={open}>
              {expanded ? "Expanded" : "Collapsed"}
            </Pressable>
          )}
        </AndroidAnchoredMenu>
        <OverlayPortalHost />
      </>,
    ),
  );

  const button = (label: string) => {
    const match = [...container.querySelectorAll("button")].find(
      (node) => (node.getAttribute("data-label") ?? node.textContent) === label,
    );
    expect(match).toBeDefined();
    return match!;
  };

  act(() => button("Scope").click());
  expect(container.textContent).toContain("Toggle");
  expect(container.textContent).toContain("Expanded");

  act(() => button("Toggle").click());
  expect(onPressAction).toHaveBeenCalledWith({ nativeEvent: { event: "toggle" } });
  expect(container.textContent).toContain("Done");

  act(() => button("Done").click());
  expect(container.textContent).not.toContain("Done");
});

it("navigates into a submenu nested inside a displayInline section and returns to root", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onPressAction = vi.fn();

  act(() =>
    root.render(
      <>
        <AndroidAnchoredMenu
          actions={[
            {
              id: "quick",
              title: "",
              displayInline: true,
              preferredElementSize: "small",
              subactions: [{ id: "rename", title: "Rename" }],
            },
            {
              id: "primary",
              title: "",
              displayInline: true,
              subactions: [
                {
                  id: "snooze",
                  title: "Snooze",
                  subactions: [{ id: "snooze:1h", title: "In 1 hour" }],
                },
              ],
            },
          ]}
          onPressAction={onPressAction}
        >
          {(open) => <Pressable onPress={open}>Thread</Pressable>}
        </AndroidAnchoredMenu>
        <OverlayPortalHost />
      </>,
    ),
  );

  const click = (title: string) => {
    const match = [...container.querySelectorAll("button")].find(
      (node) => node.textContent === title,
    );
    expect(match).toBeDefined();
    act(() => match!.click());
  };

  click("Thread");
  expect(container.textContent).toContain("Rename");
  click("Snooze");
  expect(container.textContent).toContain("In 1 hour");
  expect(container.textContent).not.toContain("Rename");

  click("Snooze");
  expect(container.textContent).toContain("Rename");

  click("Snooze");
  click("In 1 hour");
  expect(onPressAction).toHaveBeenCalledWith({ nativeEvent: { event: "snooze:1h" } });
});

it("does not open an overlay or wire long-press when no visible actions exist", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);

  act(() =>
    root.render(
      <>
        <AndroidAnchoredMenu
          actions={[{ id: "hidden-only", title: "Hidden", attributes: { hidden: true } }]}
        >
          {(open) => <Pressable onPress={open}>Empty trigger</Pressable>}
        </AndroidAnchoredMenu>
        <Menu actions={[]} longPressAccessibilityLabel="More actions" shouldOpenOnLongPress>
          <Pressable>Empty row</Pressable>
        </Menu>
        <OverlayPortalHost />
      </>,
    ),
  );

  const buttons = [...container.querySelectorAll("button")];
  const trigger = buttons.find((node) => node.textContent === "Empty trigger");
  expect(trigger).toBeDefined();
  act(() => trigger!.click());
  // No popup or backdrop button should be mounted inside OverlayPortalHost.
  expect(container.querySelectorAll("button").length).toBe(buttons.length);
  const row = buttons.find((node) => node.textContent === "Empty row");
  expect(row?.getAttribute("data-accessibility-actions")).toBeNull();
});
