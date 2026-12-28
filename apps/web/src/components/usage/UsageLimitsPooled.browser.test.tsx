import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { LimitWindows } from "./UsageLimits";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const now = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

it("renders pace ticks via CSS container queries without mount getBoundingClientRect reflows", async () => {
  const provider = claude("claudeAgent", 40, "2026-01-04T00:00:00.000Z");
  const windows = provider.usageLimits!.windows;

  using measureSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <div style={{ width: "420px" }}>
        <LimitWindows driver={provider.driver} windows={windows} now={now} />
      </div>
      <div style={{ width: "420px" }}>
        <UsageLimitsPooled
          now={now}
          presentations={
            new Map([
              [
                EnvironmentId.make("primary"),
                { entry: { target: { label: "Local" } }, serverConfig: { providers: [provider] } },
              ],
            ])
          }
        />
      </div>
    </RegistryContext.Provider>,
  );
  expect(measureSpy).not.toHaveBeenCalled();

  const bar = screen.getByRole("img", { name: /Weekly:/ }).element();
  const gapLayer = bar.children[0] as HTMLElement;
  const tick = bar.children[1] as HTMLElement;
  expect(getComputedStyle(tick).display).toBe("block");
  expect(getComputedStyle(gapLayer).clipPath).toContain("polygon(");

  // Shrink below 6px to verify the container query hides both tick and clip gap.
  bar.style.width = "4px";
  expect(getComputedStyle(tick).display).toBe("none");
  expect(getComputedStyle(gapLayer).clipPath).toBe("none");

  const segment = screen.getByRole("button", { name: /60% left/ }).element();
  const segmentTick = segment.querySelector<HTMLElement>("[style*='clamp(']")!;
  expect(getComputedStyle(segmentTick).display).toBe("flex");
  segment.style.width = "4px";
  expect(getComputedStyle(segmentTick).display).toBe("none");
});

it("surfaces per-environment limits refresh failures in a warning alert", async () => {
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={new Map()}
        failedLabels={["MacBook", "Linux Build"]}
      />
    </RegistryContext.Provider>,
  );

  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  await expect.element(screen.getByText("MacBook: Could not read limits.")).toBeVisible();
  await expect.element(screen.getByText("Linux Build: Could not read limits.")).toBeVisible();
  await expect
    .element(
      screen.getByText("No provider on the selected environments reports subscription limits."),
    )
    .not.toBeInTheDocument();
});

it("renders honest stale-age notices in the pool section and segment popover", async () => {
  const checkedAt = "2026-01-01T00:00:00.000Z";
  const failedProvider: ServerProvider = {
    ...claude("claudeAgent", 60, "2026-01-04T00:00:00.000Z"),
    displayName: "Work",
    usageLimits: {
      checkedAt,
      lastRefreshFailedAt: "2026-01-01T00:05:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 60,
          resetsAt: "2026-01-04T00:00:00.000Z",
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
  const expiredProvider: ServerProvider = {
    ...claude("claudeAgent_2", 100, "2026-01-01T00:03:00.000Z"),
    displayName: "Personal",
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 100,
          resetsAt: "2026-01-01T00:03:00.000Z",
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={Date.parse("2026-01-01T00:06:00.000Z")}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [failedProvider, expiredProvider] },
              },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect
    .element(screen.getByText("Work: Could not refresh limits · last updated 6m ago"))
    .toBeVisible();
  await expect.element(screen.getByText("Personal: Last updated 6m ago")).toBeVisible();

  await screen
    .getByRole("button", { name: /40% left/ })
    .first()
    .hover();
  const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
  await expect
    .poll(() => panel()?.textContent)
    .toContain("Could not refresh limits · last updated 6m ago");
});

it("renders a single clean stale notice without account prefix when one account or identical messages exist", async () => {
  const checkedAt = "2026-01-01T00:00:00.000Z";
  const failedProvider: ServerProvider = {
    ...claude("claudeAgent", 60, "2026-01-04T00:00:00.000Z"),
    displayName: "Work",
    usageLimits: {
      checkedAt,
      lastRefreshFailedAt: "2026-01-01T00:05:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 60,
          resetsAt: "2026-01-04T00:00:00.000Z",
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={Date.parse("2026-01-01T00:06:00.000Z")}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              {
                entry: { target: { label: "Local" } },
                serverConfig: { providers: [failedProvider] },
              },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  await expect
    .element(screen.getByText("Could not refresh limits · last updated 6m ago", { exact: true }))
    .toBeVisible();
});
