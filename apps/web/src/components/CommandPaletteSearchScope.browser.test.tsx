import "~/index.css";

import { DEFAULT_COMMAND_PALETTE_SEARCH_SCOPE } from "@t3tools/client-runtime/state/thread-search";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteSearchScopeBar } from "./CommandPaletteSearchScope";

function UnavailableProjectScope() {
  const [keys, setKeys] = useState<ReadonlyArray<string>>(["archived"]);
  return (
    <CommandPaletteSearchScopeBar
      scope={DEFAULT_COMMAND_PALETTE_SEARCH_SCOPE}
      onScopeChange={() => {}}
      projectGroups={[]}
      projectKeys={keys}
      onProjectKeysChange={setKeys}
    />
  );
}

it("lets users clear an unavailable project after the last project disappears", async () => {
  await render(<UnavailableProjectScope />);
  const picker = page.getByText("Unavailable project");
  await picker.click();
  await page.getByText("All projects").click();
  await expect.element(picker).not.toBeInTheDocument();
});
