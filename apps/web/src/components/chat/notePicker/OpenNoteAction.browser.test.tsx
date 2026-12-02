import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../../test/render";
import { OpenNoteAction } from "./OpenNoteAction";

const target = {
  environmentId: EnvironmentId.make("linked-workspace"),
  projectId: ProjectId.make("widget-project"),
  key: "release + check/17",
};
const selection = {
  environmentId: "linked-workspace",
  projectId: "widget-project",
  key: "release + check/17",
};

it("links straight to the selected note without list search", async () => {
  await using screen = await render(<OpenNoteAction target={target} />, {
    router: "/?q=previous&key=previous",
  });
  const link = screen.getByRole("link", { name: "Open note" });
  const url = new URL(link.element().getAttribute("href")!, window.location.origin);

  expect(url.pathname).toBe("/notes");
  expect(Object.fromEntries(url.searchParams)).toStrictEqual(selection);
});

it.each(["click", "Enter"])("opens the selected note without list search on %s", async (input) => {
  await using screen = await render(<OpenNoteAction target={target} />, {
    router: "/?q=previous&key=previous",
  });
  const link = screen.getByRole("link", { name: "Open note" });

  if (input === "click") {
    await link.click();
  } else {
    await userEvent.tab();
    expect(link.element()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
  }

  const location = screen.router!.history.location;
  expect(location.pathname).toBe("/notes");
  expect(Object.fromEntries(new URLSearchParams(location.search))).toStrictEqual(selection);
});
