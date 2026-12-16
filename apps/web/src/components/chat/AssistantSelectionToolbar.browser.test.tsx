import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

it("focuses the Cite button when Tab is pressed after selecting response text", async () => {
  const viewport = document.createElement("div");
  viewport.setAttribute("data-assistant-citation-viewport", "");
  viewport.style.cssText = "position:fixed;left:20px;top:20px;width:420px;height:120px;";
  const source = document.createElement("p");
  source.dataset.assistantCitationSource = "message-1";
  source.dataset.assistantCitationEnvironment = "environment";
  source.dataset.assistantCitationThread = "thread";
  source.textContent = "A selected response";
  viewport.append(source);
  document.body.append(viewport);

  try {
    await using _screen = await render(
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={{
          environmentId: EnvironmentId.make("environment"),
          threadId: ThreadId.make("thread"),
        }}
        onCite={() => true}
      />,
    );

    await act(async () => {
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });

    const cite = page.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();

    await userEvent.keyboard("{Tab}");

    await expect.element(cite).toHaveFocus();
  } finally {
    window.getSelection()?.removeAllRanges();
    viewport.remove();
  }
});
