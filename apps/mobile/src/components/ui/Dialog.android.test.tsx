import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Every click handler a button was rendered with, so a test can deliver a
// native event that was dispatched against an older render.
const renderedClicks = vi.hoisted(() => [] as Array<() => void>);
const native = vi.hoisted(() => ({ back: () => {}, tapOutside: () => {} }));

vi.mock("@expo/ui/jetpack-compose", () => {
  const Slot = (props: { readonly children?: ReactNode }) => <div>{props.children}</div>;
  const Button = (props: { readonly children?: ReactNode; readonly onClick?: () => void }) => {
    if (props.onClick) renderedClicks.push(props.onClick);
    return <button onClick={props.onClick}>{props.children}</button>;
  };
  return {
    AlertDialog: Object.assign(
      (props: {
        readonly children?: ReactNode;
        readonly onDismissRequest: () => void;
        readonly properties: {
          readonly dismissOnBackPress: boolean;
          readonly dismissOnClickOutside: boolean;
        };
      }) => {
        native.back = () => props.properties.dismissOnBackPress && props.onDismissRequest();
        native.tapOutside = () =>
          props.properties.dismissOnClickOutside && props.onDismissRequest();
        return <Slot>{props.children}</Slot>;
      },
      { Title: Slot, Text: Slot, DismissButton: Slot, ConfirmButton: Slot },
    ),
    Button,
    OutlinedButton: Button,
    Column: Slot,
    FlowRow: Slot,
    Icon: () => null,
    OutlinedTextField: Object.assign(Slot, { Label: Slot, Placeholder: Slot }),
    Text: Slot,
    useNativeState: (value: unknown) => ({ get: () => value }),
  };
});
vi.mock("./NativeThemeHost.android", () => ({
  NativeThemeHost: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("../../features/settings/appearance/useScaledTextRole", () => ({
  useScaledTextRole: () => ({}),
}));
vi.mock("../../lib/mobileTheme", () => ({ themeColorWithContrast: () => "#ffffff" }));

import * as Dialog from "./Dialog.android";

const roots: Root[] = [];

function mountHost() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<Dialog.Host />));
  return { root, container };
}

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  renderedClicks.length = 0;
  document.body.innerHTML = "";
});

it("keeps presenting dialogs after an older root's Host unmounts", () => {
  // Android activity replacement mounts the new root before the old one stops.
  const previous = mountHost();
  const current = mountHost();
  roots.splice(roots.indexOf(previous.root), 1);
  act(() => previous.root.unmount());

  act(() => Dialog.alert("Saved", undefined, [{ text: "OK" }]));

  expect(current.container.textContent).toContain("Saved");
});

it("answers Back like the Cancel button, unless the dialog must stay", () => {
  const { container } = mountHost();
  const cancel = vi.fn();
  const buttons = [{ text: "Cancel", style: "cancel" as const, onPress: cancel }, { text: "Go" }];
  const open = (...args: Parameters<typeof Dialog.alert>) => act(() => Dialog.alert(...args));

  open("Merge?", undefined, buttons);
  act(() => native.tapOutside());
  expect(container.textContent).toContain("Merge?");
  act(() => native.back());
  expect(container.textContent).toBe("");
  expect(cancel).toHaveBeenCalledTimes(1);

  open("Dictate?", undefined, buttons, { onDismiss: cancel });
  act(() => native.back());
  expect(cancel).toHaveBeenCalledTimes(2);

  open("Import failed", undefined, buttons, { cancelable: false });
  act(() => native.back());
  expect(container.textContent).toContain("Import failed");

  open("Saved", undefined, [{ text: "OK" }]);
  act(() => native.back());
  expect(container.textContent).toContain("Saved");
  expect(cancel).toHaveBeenCalledTimes(2);
});
