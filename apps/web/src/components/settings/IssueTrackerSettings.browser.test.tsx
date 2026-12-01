import { IssueTrackerKind } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ScopePicker } from "./IssueTrackerSettings";

const jira = {
  tracker: IssueTrackerKind.make("jira"),
  displayName: "Jira",
  host: "acme.atlassian.net",
  scopeNoun: "project",
  credential: { label: "API token", helpUrl: null },
  connected: true,
  account: "demo",
  detail: null,
  scopes: [
    { key: "ENG", name: "Engineering" },
    { key: "OPS", name: "Operations" },
  ],
};

it("searches listed projects and binds a key typed for one the tracker did not list", async () => {
  const onChange = vi.fn();
  await using screen = await render(
    <ScopePicker
      tracker={jira}
      project="web"
      value={["ENG"]}
      disabled={false}
      onChange={onChange}
    />,
  );

  await screen.getByRole("combobox", { name: "Jira project for web" }).click();
  const search = page.getByRole("combobox", { name: "Search or enter a project key" });
  await userEvent.fill(search, "oper");
  await expect.element(page.getByRole("option", { name: "Operations (OPS)" })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Engineering (ENG)" }))
    .not.toBeInTheDocument();

  await userEvent.fill(search, "eng");
  await expect.element(page.getByRole("option", { name: "Engineering (ENG)" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Use key/ })).not.toBeInTheDocument();

  await userEvent.fill(search, " yuzu ");
  await userEvent.keyboard("{Enter}");
  expect(onChange).toHaveBeenLastCalledWith(["ENG", "YUZU"]);
});
