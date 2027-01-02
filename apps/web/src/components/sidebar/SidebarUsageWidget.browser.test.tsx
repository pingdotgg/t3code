import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type { SidebarUsageProviderRow } from "@t3tools/client-runtime/state/sidebar-usage";
import { SidebarUsageWidget } from "./SidebarUsageWidget";

const session = {
  id: "session",
  kind: "session",
  label: "5-hour",
  usedPercent: 25,
} as const satisfies ServerProviderUsageWindow;
const weekly = {
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 60,
} as const satisfies ServerProviderUsageWindow;

const rows: SidebarUsageProviderRow[] = [
  ["codex", "OpenAI Codex"],
  ["claudeAgent", "Claude Code"],
  ["grok", "Grok Build"],
  ["antigravity", "Google Antigravity"],
  ["opencode", "OpenCode Go"],
  ["muse", "Meta Muse Code"],
].map(([driver], index) => ({
  key: `${driver}-local`,
  environmentId: "local" as EnvironmentId,
  environmentLabel: "Local",
  driver: driver as SidebarUsageProviderRow["driver"],
  providerLabel: `${driver} account`,
  session: { ...session, usedPercent: index * 10 },
  weekly,
}));

describe("SidebarUsageWidget", () => {
  it("shows six providers alongside Codex, keeps green unused quota left, and separates navigation from collapse", async () => {
    await page.viewport(1280, 800);
    const onOpen = vi.fn();
    await using screen = await render(<SidebarUsageWidget rows={rows} onOpen={onOpen} />);

    const title = screen.getByRole("button", { name: "Usage" });
    await expect.element(title).toBeVisible();
    for (const name of [
      "OpenAI Codex",
      "Claude Code",
      "Grok Build",
      "Google Antigravity",
      "OpenCode Go",
      "Meta Muse Code",
    ]) {
      await expect.element(screen.getByRole("button", { name: new RegExp(name) })).toBeVisible();
    }
    const sessionBars = screen.getByRole("progressbar", { name: "5-hour" });
    await expect.element(sessionBars.nth(5)).toHaveAttribute("aria-valuenow", "50");
    await expect.element(sessionBars.nth(0)).toHaveAttribute("aria-valuenow", "0");
    expect(sessionBars.nth(1).element().getAttribute("style")).toContain(
      "rgb(56, 185, 154) 0%, rgb(56, 185, 154) 90%, rgb(225, 106, 99) 90%",
    );

    await userEvent.click(screen.getByRole("button", { name: "Hide usage bars" }));
    await expect
      .element(screen.getByRole("button", { name: "Show usage bars" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(sessionBars).not.toBeInTheDocument();
    await userEvent.click(title);
    expect(onOpen).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Show usage bars" }));
    await expect.element(sessionBars.nth(5)).toHaveAttribute("aria-valuenow", "50");
  });
});
