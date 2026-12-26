import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerCommandMenu } from "./ComposerCommandMenu";

const UNAVAILABLE = "Pull requests are not available for this project.";

function Composer() {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button type="button">Conversation</button>
      <form ref={composerFormRef}>
        <textarea aria-label="Message" defaultValue="#" />
      </form>
      {open && (
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={[]}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="pull-request"
          emptyStateText={UNAVAILABLE}
          activeItemId={null}
          onHighlightedItemChange={() => {}}
          onSelect={() => {}}
          onDismiss={() => setOpen(false)}
        />
      )}
    </div>
  );
}

it("closes on a click outside the drawer and the composer, and stays open on clicks inside them", async () => {
  await using _ = await render(<Composer />);
  const notice = page.getByText(UNAVAILABLE);

  await notice.click();
  await page.getByRole("textbox", { name: "Message" }).click();
  await expect.element(notice).toBeVisible();

  await page.getByRole("button", { name: "Conversation" }).click();
  await expect.element(notice).not.toBeInTheDocument();
});

it("shows a GitHub issue in the # picker and selects its canonical reference", async () => {
  const issue = {
    id: "issue:media-player:60",
    type: "issue" as const,
    issue: {
      key: "60",
      displayKey: "#60",
      url: "https://github.com/example/media-player/issues/60",
    },
    label: "#60",
    description: "Issue · Retry temporary playback failures",
  };
  const onSelect = vi.fn();
  function IssueComposer() {
    const composerFormRef = useRef<HTMLFormElement>(null);
    return (
      <div>
        <form ref={composerFormRef}>
          <textarea aria-label="Message" defaultValue="#60" />
        </form>
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={[issue]}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="pull-request"
          activeItemId={issue.id}
          onHighlightedItemChange={() => {}}
          onSelect={onSelect}
          onDismiss={() => {}}
        />
      </div>
    );
  }
  await using _ = await render(<IssueComposer />);
  await expect.element(page.getByText("Issue · Retry temporary playback failures")).toBeVisible();
  await page
    .getByRole("listbox", { name: "Issues and pull requests" })
    .getByText("#60", { exact: true })
    .click();
  expect(onSelect).toHaveBeenCalledWith(issue);
});
