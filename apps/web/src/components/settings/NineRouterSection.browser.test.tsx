import type { NineRouterAction, NineRouterResult, NineRouterStatus } from "@t3tools/contracts/ipc";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { NineRouterMenuItem } from "./NineRouterSection";

it("shows the launcher failure, retries startup, and follows the verified process", async () => {
  const state: NineRouterStatus = {
    version: "0.5.123",
    installed: true,
    port: 929,
    owned: true,
    authenticated: false,
    healthy: false,
    running: false,
    apiKeyConfigured: true,
  };
  const failure =
    "router asset is missing: app/node_modules/next/dist/build/webpack/plugins/build-manifest-plugin.js";
  const run = vi.fn(async (action: NineRouterAction): Promise<NineRouterResult> => {
    const running = action === "start";
    return {
      status: { ...state, running, authenticated: running, healthy: running },
      busy: false,
      error: action === "status" ? failure : null,
      message: action === "update" ? "No staged release" : null,
    };
  });
  const logs = vi.fn(async () => ["Launcher ready"]);
  const openExternal = vi.fn(async () => true);
  using _bridge = stubGlobal("desktopBridge", {
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => true,
    nineRouter: { run, logs, openLogsFolder: vi.fn() },
    openExternal,
  });
  await using footer = await render(
    <SidebarProvider>
      <SharedTooltipProvider>
        <SidebarMenu>
          <NineRouterMenuItem />
        </SidebarMenu>
      </SharedTooltipProvider>
    </SidebarProvider>,
  );
  const trigger = footer.getByRole("button", { name: "9Router" });
  expect(run).not.toHaveBeenCalled();
  await trigger.click();
  const screen = page.getByRole("dialog", { name: "9Router" });
  await expect.element(screen.getByText(failure, { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
  await screen.getByRole("button", { name: "Retry" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Running");
  expect(run).toHaveBeenCalledWith("start");
  await expect.element(screen.getByRole("button", { name: "Start", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Dashboard" })).toBeEnabled();
  await screen.getByRole("button", { name: "Dashboard" }).click();
  expect(openExternal).toHaveBeenCalledWith("http://127.0.0.1:929/dashboard");
  await screen.getByRole("button", { name: "Live logs" }).click();
  await expect.element(screen.getByText("Launcher ready")).toBeVisible();
  await screen.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Stopped");
  await screen.getByRole("button", { name: "Update", exact: true }).click();
  await expect.element(screen.getByText("No staged release")).toBeVisible();
  expect(run).toHaveBeenCalledWith("update");
  await userEvent.keyboard("{Escape}");
  await expect.element(screen).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it("keeps the dashboard disabled when the launcher reports no port", async () => {
  const state: NineRouterStatus = {
    version: null,
    installed: true,
    owned: true,
    authenticated: true,
    healthy: true,
    running: true,
    apiKeyConfigured: true,
  };
  let status: NineRouterStatus | null = state;
  const run = vi.fn(async (): Promise<NineRouterResult> => ({
    status,
    busy: false,
    error: null,
  }));
  using _bridge = stubGlobal("desktopBridge", {
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentEnabled: () => true,
    nineRouter: { run, logs: vi.fn(async () => []), openLogsFolder: vi.fn() },
    openExternal: vi.fn(async () => true),
  });
  await using footer = await render(
    <SidebarProvider>
      <SharedTooltipProvider>
        <SidebarMenu>
          <NineRouterMenuItem />
        </SidebarMenu>
      </SharedTooltipProvider>
    </SidebarProvider>,
  );
  await footer.getByRole("button", { name: "9Router" }).click();
  const screen = page.getByRole("dialog", { name: "9Router" });
  await expect.element(screen.getByRole("button", { name: "Dashboard" })).toBeDisabled();
  status = null;
  await screen.getByRole("button", { name: "Refresh" }).click();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Loading…");
  await expect.element(screen.getByRole("button", { name: "Dashboard" })).toBeDisabled();
});
