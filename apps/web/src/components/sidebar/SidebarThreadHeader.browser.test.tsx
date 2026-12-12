import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarThreadHeader } from "./SidebarThreadHeader";

function SearchHeader() {
  const [searchQuery, setSearchQuery] = useState("example");
  const searchInputRef = useRef<HTMLInputElement>(null);
  return (
    <SharedTooltipProvider>
      <SidebarProvider>
        <SidebarThreadHeader
          hasProjects={false}
          projectScope={null}
          onNewThread={() => {}}
          newThreadDisabled={false}
          newThreadShortcutLabel={null}
          newThreadInProjectShortcutLabel={null}
          showNewThreadInProjectHint={false}
          searchInputRef={searchInputRef}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          onSearchKeyDown={() => {}}
          isSearching={searchQuery !== ""}
          searchResultCount={0}
          activeSearchResultIndex={0}
          onClearSearch={() => setSearchQuery("")}
        />
      </SidebarProvider>
    </SharedTooltipProvider>
  );
}

it("labels the clear-search button on hover", async () => {
  await using screen = await render(<SearchHeader />);
  await userEvent.hover(screen.getByRole("button", { name: "Clear thread search" }));
  await expect.element(page.getByText("Clear thread search", { exact: true })).toBeVisible();
});

it("labels the clear-search button on keyboard focus and returns focus after activation", async () => {
  await using screen = await render(<SearchHeader />);
  const search = screen.getByRole("combobox", { name: "Search threads" });
  const clear = screen.getByRole("button", { name: "Clear thread search" });
  await userEvent.click(search);
  await userEvent.tab();
  await expect.element(clear).toHaveFocus();
  await expect.element(page.getByText("Clear thread search", { exact: true })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(search).toHaveValue("");
  await expect.element(search).toHaveFocus();
});
