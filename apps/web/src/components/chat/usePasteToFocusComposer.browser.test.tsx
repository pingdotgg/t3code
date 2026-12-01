import { ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { act } from "../../../test/render";
import { renderInSplitPane } from "../../../test/splitPane";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { ChatComposerHandle } from "./ChatComposer";
import { usePasteToFocusComposer } from "./usePasteToFocusComposer";

function PaneChat({ composerRef }: { composerRef: ComposerHandleRef }) {
  usePasteToFocusComposer(ThreadId.make("thread"), composerRef);
  return <p>Timeline</p>;
}

function paneChat(name: string, pasted: string[]) {
  const handle: Partial<ChatComposerHandle> = {
    isModelPickerOpen: () => false,
    pasteTextAtEnd: (clipboardData) => {
      pasted.push(`${name}: ${clipboardData.getData("text/plain")}`);
      return true;
    },
  };
  return <PaneChat composerRef={{ current: handle as ChatComposerHandle }} />;
}

async function pasteOnPage(text: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  await act(() =>
    document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true })),
  );
}

it("sends a stray paste to the focused pane's composer only", async () => {
  const pasted: string[] = [];
  await using screen = await renderInSplitPane(
    [paneChat("left", pasted), paneChat("right", pasted)],
    { paneWidths: [480, 480] },
  );
  await pasteOnPage("first");
  expect(pasted).toEqual(["left: first"]);

  await screen.focusPane(1);
  await pasteOnPage("second");
  expect(pasted).toEqual(["left: first", "right: second"]);
});
