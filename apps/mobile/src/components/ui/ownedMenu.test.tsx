import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { ownedMenu } from "./ownedMenu";

it("closes an open menu when its row is reused, so Delete cannot hit the next thread", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Like a native menu, each mounted instance keeps its own open state and calls its latest handler.
  const mounted = new Set<{ onDelete: () => void }>();
  const Menu = ownedMenu(function NativeMenu(props: { readonly onDelete: () => void }) {
    const [instance] = useState(() => ({ onDelete: props.onDelete }));
    useEffect(() => {
      instance.onDelete = props.onDelete;
    });
    useEffect(() => {
      mounted.add(instance);
      return () => void mounted.delete(instance);
    }, [instance]);
    return null;
  });
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  const deleted: string[] = [];
  const show = (thread: string) =>
    act(() => root.render(<Menu resetKey={thread} onDelete={() => deleted.push(thread)} />));
  const openMenu = () => {
    const [instance] = mounted;
    return () => {
      if (instance && mounted.has(instance)) instance.onDelete();
    };
  };

  show("thread-a");
  const pickDelete = openMenu();
  show("thread-a");
  pickDelete();
  expect(deleted, "an update to the same thread keeps its menu").toEqual(["thread-a"]);

  const pickStaleDelete = openMenu();
  show("thread-b");
  pickStaleDelete();
  expect(deleted).toEqual(["thread-a"]);

  openMenu()();
  expect(deleted).toEqual(["thread-a", "thread-b"]);
});
