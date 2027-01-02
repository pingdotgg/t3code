import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { AppBarProps } from "./AppBar.types";

vi.mock("react-native", () => ({
  View: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-screens", () => ({
  FormSheet: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("./ScreenContent", () => ({ ScreenContent: () => null }));
vi.mock("./AppBar", () => ({
  AppBar: (props: AppBarProps) =>
    props.onClose || props.onBack ? (
      <button disabled={props.dismissDisabled} onClick={props.onClose ?? props.onBack} />
    ) : null,
}));

import { Sheet } from "./Sheet.android";

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

it.each([
  ["a form", { label: "Save", onPress: () => {} }],
  ["a sheet without a confirm button", undefined],
])("keeps the same close button on %s while it can't be closed", (_name, confirm) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const requestClose = vi.fn();
  const render = (saving: boolean) =>
    act(() =>
      root.render(
        <Sheet
          title="Edit"
          dismissDisabled={saving}
          onCloseRequest={requestClose}
          onClose={() => {}}
          {...(confirm ? { confirm } : {})}
        >
          {null}
        </Sheet>,
      ),
    );

  render(false);
  const button = container.querySelector("button");
  render(true);
  expect(container.querySelector("button")).toBe(button);
  act(() => button!.click());
  expect(requestClose).not.toHaveBeenCalled();
  render(false);
  act(() => button!.click());
  expect(requestClose).toHaveBeenCalledOnce();
});
