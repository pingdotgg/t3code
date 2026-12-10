import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

it("opens selection actions at the release point of a multiline drag", async () => {
  const viewport = document.createElement("div");
  viewport.style.cssText = "position:fixed;inset:0;padding:80px 10px";
  await using screen = await render(
    <>
      <p data-assistant-citation-source="message-1">
        <span>Start</span> here, then select across these lines.
        <br />
        Another line.
        <br />
        Some text preceding the <span>selected</span> word.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  const word = screen.getByText("selected", { exact: true });
  const rect = word.element().getBoundingClientRect();
  const start = screen.getByText("Start", { exact: true });
  await start.hover();
  await commands.pointerDown();
  await word.hover();
  await commands.pointerUp();
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  const pill = toolbar.element().getBoundingClientRect();
  expect(Math.abs(pill.left - (rect.left + rect.width / 2))).toBeLessThan(3);
  const releaseY = rect.top + rect.height / 2;
  expect(releaseY - pill.bottom).toBeGreaterThan(0);
  expect(releaseY - pill.bottom).toBeLessThan(12);
});
