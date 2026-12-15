import { describe, expect, it, vi } from "vite-plus/test";
import { InboxIcon } from "lucide-react";

import "~/index.css";
import { render } from "../../../test/render";
import { Button } from "./button";
import { EmptyState } from "./empty-state";

describe("EmptyState", () => {
  it("renders the copy and both actions", async () => {
    const onPrimary = vi.fn();
    await using screen = await render(
      <EmptyState
        icon={<InboxIcon aria-hidden />}
        title="No items yet"
        description="Create the first item."
        primaryAction={<Button onClick={onPrimary}>Create item</Button>}
        secondaryAction={<Button variant="outline">Import</Button>}
        size="compact"
      />,
    );
    await expect.element(screen.getByText("No items yet")).toBeVisible();
    await expect.element(screen.getByText("Create the first item.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Import" })).toBeVisible();
    await screen.getByRole("button", { name: "Create item" }).click();
    expect(onPrimary).toHaveBeenCalledTimes(1);
  });
});
