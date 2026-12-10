import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";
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

it.each([
  ["This part is good", "This part is good."],
  ["Request deletion", "Delete this part."],
  ["type", "G"],
])("adds the selected passage and comment for %s", async (action, comment) => {
  const viewport = document.createElement("div");
  const onCite = vi.fn(() => true);
  await using screen = await render(
    <>
      <p data-assistant-citation-source="message-2">
        A <span>passage</span> to annotate.
      </p>
      <AssistantSelectionToolbar
        viewport={viewport}
        onCite={onCite}
        threadRef={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
      />
    </>,
    { container: viewport },
  );
  await screen.getByText("passage", { exact: true }).dblClick();
  if (action === "type") {
    await userEvent.keyboard("G");
    expect(onCite).toHaveBeenCalledWith(
      expect.objectContaining({ text: "passage", comment }),
      expect.objectContaining({ viewport }),
    );
  } else {
    await page.getByRole("button", { name: action, exact: true }).click();
    expect(onCite).toHaveBeenCalledWith(expect.objectContaining({ text: "passage", comment }));
  }
  expect(onCite).toHaveBeenCalledTimes(1);
  expect(viewport.textContent).toContain("A passage to annotate.");
});
