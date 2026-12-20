import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import type { SidebarAccount } from "../../hooks/sidebarUsage";
import { UsageStack } from "./SidebarUsageIndicators";

const now = Date.parse("2026-12-13T08:00:00Z");

function entry(key: string, outer = 86, inner = 32): SidebarAccount & { connected: boolean } {
  const session = {
    id: "primary",
    kind: "session",
    label: "Session",
    usedPercent: 100 - outer,
    resetsAt: "2026-12-13T10:30:00Z",
    windowDurationMins: 300,
  } as const;
  const weekly = {
    id: "secondary",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 100 - inner,
    resetsAt: "2026-12-15T02:00:00Z",
    windowDurationMins: 10080,
  } as const;
  return {
    account: {
      key,
      driver: ProviderDriverKind.make(key),
      displayName: null,
      email: "private@example.invalid",
      plan: undefined,
      environments: [],
      sourceLabel: "Work",
      accentColor: "#2678be",
      redeem: null,
      limits: { checkedAt: new Date(now).toISOString(), windows: [session, weekly] },
    },
    session,
    weekly,
    connected: true,
  };
}

it.each([0, 25, 50, 75, 100])(
  "draws two clockwise rings at %i percent with one native logo",
  async (value) => {
    await using screen = await render(
      <UsageStack entries={[entry("codex", value, value)]} now={now} onNavigate={vi.fn()} />,
    );
    const button = screen.container.querySelector("button")!;
    expect(button.getBoundingClientRect().width).toBe(44);
    const svg = button.querySelector('svg[viewBox="0 0 44 44"]')!;
    expect(button.querySelectorAll("svg")).toHaveLength(2);
    expect((svg as SVGElement).style.color).toBe("rgb(38, 120, 190)");
    for (const [index, radius] of [20, 15].entries()) {
      const ring = svg.querySelectorAll("g")[index]!;
      expect(ring.getAttribute("transform")).toBe("rotate(-90 22 22)");
      const progress = ring.querySelector("circle[stroke-dashoffset]")!;
      expect(Number(progress.getAttribute("r"))).toBe(radius);
      expect(Number(progress.getAttribute("stroke-dashoffset"))).toBeCloseTo(
        2 * Math.PI * radius * (1 - value / 100),
      );
      expect(ring.querySelector("circle[transform]")?.getAttribute("transform")).toBe(
        index === 0 ? "rotate(180 22 22)" : "rotate(90 22 22)",
      );
    }
  },
);

it("opens one account at a time on hover, masks email, follows time and preserves expired usage", async () => {
  const entries = [entry("codex"), entry("claudeAgent", 45, 0)];
  const navigate = vi.fn();
  const stack = (time: number) => <UsageStack entries={entries} now={time} onNavigate={navigate} />;
  await using screen = await render(stack(now));
  await screen.getByRole("button").first().hover();
  await expect.element(page.getByText("86% left")).toBeVisible();
  await expect.element(page.getByText("32% left")).toBeVisible();
  await expect.element(page.getByText("in 2h 30m")).toBeVisible();
  expect(document.body.innerHTML).not.toContain("private@example.invalid");
  await screen.rerender(stack(now + 60000));
  await expect.element(page.getByText("in 2h 29m")).toBeVisible();
  await screen.rerender(stack(now + 150 * 60000));
  await expect.element(page.getByText("Awaiting update")).toBeVisible();
  await expect.element(page.getByText("86% left")).toBeVisible();
  await screen.getByRole("button", { name: /Claude/ }).hover();
  await expect.element(page.getByText("45% left")).toBeVisible();
  await expect.element(page.getByText("86% left")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: /Claude/ }).click();
  expect(navigate).toHaveBeenCalledTimes(1);
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.unhover(screen.getByRole("button", { name: /Claude/ }));
  await screen.getByRole("button", { name: /Claude/ }).hover();
  await expect.element(page.getByText("45% left")).toBeVisible();
});

it("supports keyboard focus, Escape and activation for stale incomplete readings", async () => {
  const navigate = vi.fn();
  await using screen = await render(
    <UsageStack
      entries={[{ ...entry("codex"), connected: false, weekly: null }]}
      now={now}
      onNavigate={navigate}
    />,
  );
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByText("Unavailable")).toBeVisible();
  await expect.element(page.getByText(/Last known usage\./)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(navigate).toHaveBeenCalledTimes(1);
});

it("shows a dynamic HTTP quota label and omits an unavailable secondary row", async () => {
  const base = entry("deepai", 84);
  const label = "Theos · daily (12.5/240 used)";
  const session = {
    ...base.session!,
    id: "daily-theos",
    label,
    windowDurationMins: undefined,
  };
  const quota: SidebarAccount & { connected: boolean } = {
    ...base,
    account: { ...base.account, displayName: "DeepAI" },
    session,
    weekly: null,
    sessionLabel: label,
    weeklyLabel: null,
  };
  await using screen = await render(
    <UsageStack entries={[quota]} now={now} onNavigate={vi.fn()} />,
  );

  await screen.getByRole("button").hover();
  await expect.element(page.getByText(label)).toBeVisible();
  await expect.element(page.getByText("84% left")).toBeVisible();
  await expect.element(page.getByText("in 2h 30m")).toBeVisible();
  await expect.element(page.getByText("5-hour")).not.toBeInTheDocument();
  await expect.element(page.getByText("Weekly")).not.toBeInTheDocument();
  await expect.element(page.getByText("Unavailable")).not.toBeInTheDocument();
  const svg = screen.container.querySelector('svg[viewBox="0 0 44 44"]')!;
  expect(svg.querySelectorAll("circle[stroke-dashoffset]")).toHaveLength(1);
  expect(svg.querySelectorAll("circle[transform]")).toHaveLength(0);
});

it("keeps a touch press on the page until the navigation action", async () => {
  const navigate = vi.fn();
  await using screen = await render(
    <UsageStack entries={[entry("codex")]} now={now} onNavigate={navigate} />,
  );
  const trigger = screen.container.querySelector("button")!;
  for (const type of ["pointerdown", "pointerup", "click"]) {
    trigger.dispatchEvent(
      new PointerEvent(type, { pointerType: "touch", bubbles: true, detail: 1 }),
    );
  }
  await expect.element(page.getByRole("button", { name: "Open usage" })).toBeVisible();
  expect(navigate).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Open usage" }).click();
  expect(navigate).toHaveBeenCalledTimes(1);
});
