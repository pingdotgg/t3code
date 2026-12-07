import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

it.each([
  { badgeIcon: "shuffle", badgeText: "" },
  { badgeIcon: undefined, badgeText: "AS" },
])(
  "a badge with icon $badgeIcon names the instance on hover and shows '$badgeText'",
  async ({ badgeIcon, badgeText }) => {
    await using screen = await render(
      <SharedTooltipProvider>
        <div className="p-20">
          <ProviderInstanceIcon
            driverKind={ProviderDriverKind.make("claudeAgent")}
            displayName="Auto seat"
            badgeIcon={badgeIcon}
            showBadge
          />
        </div>
      </SharedTooltipProvider>,
    );

    const icon = screen.getByRole("img", { name: "Auto seat" });
    await expect.element(icon).toBeVisible();
    const badge = icon.element().lastElementChild!;
    expect(badge.textContent).toBe(badgeText);
    expect(badge.querySelector("[data-badge-icon]") !== null).toBe(badgeIcon !== undefined);

    await userEvent.hover(icon);
    await expect.element(page.getByText("Auto seat", { exact: true })).toBeVisible();
  },
);
