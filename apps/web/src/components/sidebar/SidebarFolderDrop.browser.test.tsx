import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarFolderDrop } from "./SidebarFolderDrop";

const toastAdd = vi.hoisted(() => vi.fn());
vi.mock("../ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/toast")>();
  return { ...actual, toastManager: { ...actual.toastManager, add: toastAdd } };
});
vi.mock("../../hooks/useOpenLocalWorkspace", () => ({
  useOpenLocalWorkspace: () => ({ ready: false, open: vi.fn() }),
}));

function dropFile(target: Element) {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["png"], "shot.png", { type: "image/png" }));
  for (const type of ["dragenter", "dragover", "drop"]) {
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  }
}

describe("SidebarFolderDrop", () => {
  it("ignores drops on content portaled out of the sidebar, such as an open menu", async () => {
    const screen = await render(
      <SidebarFolderDrop>
        <div data-testid="inside">sidebar</div>
        {createPortal(<div data-testid="portaled">menu</div>, document.body)}
      </SidebarFolderDrop>,
    );

    dropFile(page.getByTestId("portaled").element());
    expect(toastAdd).not.toHaveBeenCalled();

    dropFile(screen.getByTestId("inside").element());
    expect(toastAdd).toHaveBeenCalledTimes(1);
  });
});
