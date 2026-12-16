import { botThreadId, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { useBotShadeStore } from "../botShade";
import { BotShadeSheet } from "./BotShade";

describe("BotShadeSheet", () => {
  it("closes on Esc and on its handle, leaving the page behind where it was", async () => {
    useBotShadeStore.setState({ open: false, creation: null });
    const environmentId = EnvironmentId.make("environment-laptop");
    await using screen = await render(
      <BotShadeSheet target={{ environmentId, threadId: botThreadId(environmentId) }} />,
      { router: "/pull-requests?state=open" },
    );
    const shade = page.getByRole("dialog", { name: "Bot · environment-laptop" });

    useBotShadeStore.setState({ open: true });
    await expect.element(shade).toBeVisible();
    // No machine is connected, so creating the missing bot thread fails visibly.
    await expect.element(page.getByText("Could not start the bot")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(shade).not.toBeInTheDocument();

    useBotShadeStore.setState({ open: true });
    await page.getByRole("button", { name: "Close bot" }).click();
    await expect.element(shade).not.toBeInTheDocument();

    expect(useBotShadeStore.getState().open).toBe(false);
    expect(screen.router!.state.location.href).toBe("/pull-requests?state=open");
  });
});
