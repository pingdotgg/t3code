import "../../index.css";

import { expect, it } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";

it("offers Undo without a keyboard shortcut on touch devices", async () => {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  expect(window.matchMedia("(pointer: coarse)").matches).toBe(true);
  useThreadUndoNotice.setState({
    notice: { action: "Settled", count: 1, undo: async () => {} },
  });
  using _notice = {
    [Symbol.dispose]: () => useThreadUndoNotice.setState({ notice: null }),
  };
  await using _screen = await render(<SidebarThreadUndoNotice />);

  await expect.element(page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
});
