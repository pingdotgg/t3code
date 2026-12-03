import "~/index.css";
import { ProviderDriverKind, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { goalNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("offers Resume on an idle active goal only where the provider can resume it", async () => {
  const view = (driver: string) => (
    <ThreadNow
      attention={null}
      work={null}
      goal={goalNowItem({
        threadId: ThreadId.make("thread"),
        goal: { objective: "Ship the feature", status: "active" },
        driver: ProviderDriverKind.make(driver),
        isWorking: false,
        onSendCommand: async () => undefined,
      })}
    />
  );
  await using screen = await render(view("codex"));
  await expect.element(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();

  await screen.rerender(view("claudeAgent"));
  await expect.element(page.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Resume", exact: true }))
    .not.toBeInTheDocument();
});
