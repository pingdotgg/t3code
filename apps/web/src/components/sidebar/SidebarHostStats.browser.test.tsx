import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostStats } from "./SidebarHostStats";

vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      { environmentId: "r", label: "R", connection: { phase: "connected" } },
      { environmentId: "s", label: "S", connection: { phase: "connected" } },
      { environmentId: "k", label: "K", connection: { phase: "offline" } },
    ],
  }),
}));

vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      fleetRolloutBlockers: ({ environmentId }: { environmentId: string }) => environmentId,
      liveHostResources: () => "resources",
    },
  };
});
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (source: string | null) => ({
    data:
      source === "r"
        ? [
            {
              runId: "run-1",
              threadId: "needs-input",
              title: "Decide database migration",
              status: "waiting",
              startedAt: "2026-12-03T19:00:00Z",
              requestedAt: "2026-12-03T19:00:00Z",
            },
          ]
        : source === "s"
          ? []
          : source === "resources"
            ? {
                totalMemoryBytes: 16 * 1024 ** 3,
                availableMemoryBytes: 10 * 1024 ** 3,
                cpuUtilization: 0.21,
                diskFreeBytes: 100 * 1024 ** 3,
              }
            : null,
    isPending: false,
    error: null,
  }),
}));

describe("SidebarHostStats", () => {
  it("opens stats and links an exact rollout blocker back to its thread", async () => {
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <SidebarMenu>
            <SidebarHostStats />
          </SidebarMenu>
        </SidebarProvider>
      </SharedTooltipProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Host stats" }));
    const popup = page.getByRole("dialog", { name: "Host stats" });
    await expect.element(popup.getByText("Fleet update blocked by one turn")).toBeVisible();
    await expect.element(popup.getByText(/Waiting for your input/)).toBeVisible();
    await expect.element(popup.getByText(/Started/)).toBeVisible();
    await expect
      .element(popup.getByRole("link", { name: "Decide database migration" }))
      .toHaveAttribute("href", "/r/needs-input");
    await expect
      .element(popup.getByRole("link", { name: "Diagnostics" }).first())
      .toHaveAttribute("href", "/settings/diagnostics?machine=r");
    await expect.element(popup.getByText(/21% CPU in use/).first()).toBeVisible();
    await expect.element(popup.getByText("No fleet update blockers")).toBeVisible();
    await expect.element(popup.getByText("Disconnected · update readiness unknown")).toBeVisible();
  });
});
