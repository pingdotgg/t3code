import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/reactivity";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { UsageLimitsSection } from "../usage/UsageLimits";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { collectLimitAccounts, type LimitPresentations } from "@t3tools/shared/usageLimits";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { resolveUsageTarget } from "~/uiFeedback/usageTarget";
import { axeViolations } from "../../../test/axe";
import { codexLimitPresentations } from "../../../test/limitPresentations";
import { act, fakeTimers, render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { UsageLimitsGlance } from "../usage/UsageLimitsGlance";
import { SidebarNavRail, SidebarNavRailUsageItem } from "./SidebarNavRail";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

const state = vi.hoisted(() => ({ presentations: new Map() as LimitPresentations }));

vi.mock("../../state/presentation", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsWithProvidersAtom: Atom.make(() => state.presentations),
    },
  };
});

function readings(checkedAt: string, resetsAt?: string): LimitPresentations {
  return codexLimitPresentations(checkedAt, [
    {
      id: "primary",
      kind: "session",
      label: "5-hour",
      usedPercent: 90,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    },
    { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 80 },
  ]);
}

it.each(["timer", "focus", "visibilitychange"] as const)(
  "updates the closed Usage rail badge at resets after %s without minute renders",
  async (wake) => {
    const checkedAt = "2026-11-21T12:00:00.000Z";
    state.presentations = readings(checkedAt, "2026-11-21T12:02:30.000Z");
    using _timers = fakeTimers();
    vi.setSystemTime(new Date(checkedAt));
    const rendered = vi.fn();
    await using screen = await render(
      <SidebarProvider>
        <SidebarMenu>
          <Profiler id="usage" onRender={rendered}>
            <SidebarNavRailUsageItem isActive={false} onOpenUsage={() => {}} />
          </Profiler>
        </SidebarMenu>
      </SidebarProvider>,
      { router: "/projects" },
    );
    await expect.element(screen.getByRole("button", { name: /Usage:.*10% left/ })).toBeVisible();
    await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
    rendered.mockClear();

    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(rendered).not.toHaveBeenCalled();
    if (wake === "timer") {
      await act(() => vi.advanceTimersByTimeAsync(30_000));
    } else {
      await act(() => {
        vi.setSystemTime(new Date("2026-11-21T13:02:00.000Z"));
        if (wake === "focus") globalThis.window.dispatchEvent(new Event("focus"));
        else document.dispatchEvent(new Event("visibilitychange"));
      });
    }
    expect(rendered).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: /Usage:.*20% left/ }).query()).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(rendered).toHaveBeenCalledTimes(1);
  },
);

it("keeps other providers visible when a Claude session is exhausted", async () => {
  const checkedAt = "2026-11-21T12:00:00.000Z";
  const desk = EnvironmentId.make("desk");
  const codex = codexLimitPresentations(checkedAt, [
    { id: "primary", kind: "session", label: "Session", usedPercent: 20 },
  ]).get(desk)!;
  const provider = codex.serverConfig!.providers[0]!;
  state.presentations = new Map([
    [
      desk,
      {
        ...codex,
        serverConfig: {
          providers: [
            provider,
            {
              ...provider,
              instanceId: ProviderInstanceId.make("claudeAgent"),
              driver: ProviderDriverKind.make("claudeAgent"),
              usageLimits: {
                checkedAt,
                windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
              },
            },
          ],
        },
      },
    ],
  ]);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <SidebarMenu>
          <SidebarNavRailUsageItem isActive={false} onOpenUsage={() => {}} />
        </SidebarMenu>
      </SidebarProvider>
    </RegistryContext>,
    { router: "/projects" },
  );
  const trigger = screen.getByRole("button", { name: /^Usage/ });
  await expect.element(trigger).toHaveAccessibleName(/Codex.*80% left/);
  await expect.element(trigger).toHaveAccessibleName(/Claude.*0% left/);
  await trigger.hover();
  await expect.element(page.getByText("Codex Session: 80% left", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Claude Session: 0% left", { exact: true })).toBeVisible();
  await trigger.click();
  const glance = page.getByRole("dialog", { name: "Usage limits" });
  await expect.element(glance.getByText("80% left", { exact: true })).toBeVisible();
  await expect.element(glance.getByText("0% left", { exact: true })).toBeVisible();
});

it("the Usage rail item opens a focused popover that reaches Usage and closes on Escape", async () => {
  state.presentations = readings("2026-11-21T12:00:00.000Z");
  const openUsage = vi.fn();
  await using screen = await render(
    <SidebarProvider>
      <button type="button">Before the rail</button>
      <SidebarMenu>
        <SidebarNavRailUsageItem isActive={false} onOpenUsage={openUsage} />
      </SidebarMenu>
    </SidebarProvider>,
    { router: "/projects" },
  );
  const trigger = screen.getByRole("button", { name: /^Usage:.*% left/ });

  (screen.getByRole("button", { name: "Before the rail" }).element() as HTMLElement).focus();
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");

  const popover = page.getByRole("dialog", { name: "Usage limits" });
  await expect.element(popover.getByText("20% left")).toBeVisible();
  const open = popover.getByRole("button", { name: "Open Usage" });
  await expect.element(open).toHaveFocus();
  expect(await axeViolations(popover.element())).toEqual([]);

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  expect(openUsage).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  await expect.element(open).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(openUsage).toHaveBeenCalledOnce();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("an open Usage glance with no future reset does not subscribe to minute ticks", async () => {
  const checkedAt = "2026-11-21T12:00:00.000Z";
  state.presentations = readings(checkedAt);
  using _timers = fakeTimers();
  vi.setSystemTime(new Date(checkedAt));
  const rendered = vi.fn();
  await using screen = await render(
    <Profiler id="glance" onRender={rendered}>
      <UsageLimitsGlance accounts={collectLimitAccounts(state.presentations)} />
    </Profiler>,
  );
  await expect.element(screen.getByText("20% left")).toBeVisible();
  rendered.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(rendered).not.toHaveBeenCalled();
});

it("an empty web Limits section displays its message without a minute subscription", async () => {
  const serverConfig = {
    providers: [],
    environment: { capabilities: {} },
    settings: DEFAULT_SERVER_SETTINGS,
  };
  state.presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig,
        connection: { phase: "connected" },
      },
    ],
  ]);
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  using minute = vi.spyOn(minuteTick, "subscribe");
  await using screen = await render(
    <RegistryContext value={registry}>
      <UsageLimitsSection selectedEnvironmentIds={null} hiddenProviders={new Set()} />
    </RegistryContext>,
  );
  expect(screen.container.textContent).toMatch(/No provider/);
  expect(minute).not.toHaveBeenCalled();
});

it("keeps Work destinations available as the page header shrinks", async () => {
  await using screen = await render(
    <WorkspacePageHeader style={{ width: 1300 }}>Manual steps</WorkspacePageHeader>,
    { router: "/manual-steps" },
  );
  const nav = screen.getByRole("navigation", { name: "Work pages" });
  const tab = nav.getByRole("button", { name: "Manual steps" });
  await expect.element(tab).toHaveAttribute("aria-current", "page");
  await expect.element(tab).toBeVisible();
  screen.container.querySelector("header")!.style.width = "320px";
  await nav.getByRole("button", { name: "Work pages" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Manual steps" }))
    .toHaveAttribute("aria-current", "page");
  const artifacts = page.getByRole("menuitem", { name: "Artifacts" });
  expect(resolveUsageTarget(artifacts.element())).toBe("nav:artifacts");
  await artifacts.click();
  await expect.poll(() => screen.router?.state.location.pathname).toBe("/artifacts");
});

it("the rail keeps its six places and has no Problems or Manual steps item of its own", async () => {
  state.presentations = readings("2026-11-21T12:00:00.000Z");
  await using screen = await render(
    <SidebarProvider>
      <SidebarNavRail />
    </SidebarProvider>,
    { router: "/manual-steps" },
  );
  const rail = screen.getByRole("navigation", { name: "Sections" });
  await expect.element(rail.getByRole("button", { name: "Settings" })).toBeVisible();
  const names = rail
    .getByRole("button")
    .elements()
    .map((button) => button.getAttribute("aria-label"));
  expect(names).toEqual([
    "Threads",
    "Projects",
    "Work",
    "Fleet",
    expect.stringMatching(/^Usage/),
    "Settings",
  ]);
  expect(rail.element().querySelector('[data-ui-usage="problems"]')).toBeNull();
});
