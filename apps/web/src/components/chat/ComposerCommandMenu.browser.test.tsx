import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";
import { createComposerMenuHighlight } from "./composerMenuHighlight";

const UNAVAILABLE = "Pull requests are not available for this project.";

function Composer() {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  const [highlight] = useState(createComposerMenuHighlight);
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
          highlight={highlight}
          searchKey="#"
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

it("renders and selects top-level and nested thread-group items with breadcrumbs", async () => {
  const onSelect = vi.fn();
  const items: ComposerCommandItem[] = [
    {
      id: "thread-group:env-1:grp-work",
      type: "thread-group",
      environmentId: EnvironmentId.make("env-1"),
      group: { id: "grp-work", name: "Work" },
      breadcrumb: "Work",
      activeThreadCount: 3,
      label: "Work",
      description: "Group · 3 active",
    },
    {
      id: "thread-group:env-1:grp-frontend",
      type: "thread-group",
      environmentId: EnvironmentId.make("env-1"),
      group: {
        id: "grp-frontend",
        name: "Frontend",
        parents: [{ id: "grp-work", name: "Work" }],
      },
      breadcrumb: "Work / Frontend",
      activeThreadCount: 1,
      label: "Frontend",
      description: "Work / Frontend · 1 active",
    },
  ];

  function GroupMenu() {
    const composerFormRef = useRef<HTMLFormElement>(null);
    const [highlight] = useState(createComposerMenuHighlight);
    return (
      <div>
        <form ref={composerFormRef}>
          <textarea aria-label="Message" defaultValue="@work" />
        </form>
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={items}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="path"
          highlight={highlight}
          searchKey="@work"
          onSelect={onSelect}
          onDismiss={() => {}}
        />
      </div>
    );
  }

  await using _ = await render(<GroupMenu />);
  await expect.element(page.getByText("Group · 3 active")).toBeVisible();
  const nestedOption = page.getByRole("option", { name: /Frontend.*Work \/ Frontend · 1 active/ });
  await expect.element(nestedOption).toBeVisible();
  await nestedOption.click();
  expect(onSelect).toHaveBeenCalledWith(items[1]);
});
