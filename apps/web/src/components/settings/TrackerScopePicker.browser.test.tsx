import "~/index.css";

import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TrackerScopePicker, type TrackerScopeOption } from "./TrackerScopePicker";

/** 600 filler scopes with GCP appended at the very end, past any pre-downloaded page. */
const fixtureScopes = (): ReadonlyArray<TrackerScopeOption> => {
  const scopes: TrackerScopeOption[] = [];
  for (let index = 1; index <= 600; index += 1) {
    scopes.push({
      key: `PROJ${String(index).padStart(4, "0")}`,
      name: `Project ${index}`,
      addable: true,
    });
  }
  scopes.push({ key: "GCP", name: "Google Cloud Platform HCP", addable: true });
  return scopes;
};

/** The picker is controlled; the harness owns the query like the binding row does. */
function Picker({
  options,
  value,
  onValueChange,
}: {
  readonly options: ReadonlyArray<TrackerScopeOption>;
  readonly value: ReadonlyArray<string>;
  readonly onValueChange: (next: ReadonlyArray<string>) => void;
}) {
  const [query, setQuery] = useState("");
  return (
    <TrackerScopePicker
      options={options}
      value={value}
      onValueChange={onValueChange}
      query={query}
      onQueryChange={setQuery}
      disabled={false}
      scopeNoun="project"
      ariaLabel="Jira project for demo"
    />
  );
}

it("searches scopes past the first page of the list", async () => {
  const onValueChange = vi.fn();
  await using screen = await render(
    <Picker options={fixtureScopes()} value={[]} onValueChange={onValueChange} />,
  );

  await screen.getByRole("combobox", { name: "Jira project for demo" }).click();
  await userEvent.type(page.getByRole("combobox", { name: "Search projects" }), "google cloud");
  const google = page.getByRole("option", { name: "Google Cloud Platform HCP (GCP)" });
  await expect.element(google).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "Project 1 (PROJ0001)" }))
    .not.toBeInTheDocument();

  await google.click();
  expect(onValueChange).toHaveBeenLastCalledWith(["GCP"]);
});
