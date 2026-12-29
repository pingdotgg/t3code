import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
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

it("opens and closes the details of a limit that only the picked account shows", async () => {
  // Together the accounts report both Cursor pools, which hides the total that the first one has.
  const cursor = (id: string, windows: readonly string[]): ServerProvider => {
    const base = claude(id, 40, "2026-01-03T00:00:00.000Z");
    const [window] = base.usageLimits!.windows;
    return {
      ...base,
      driver: ProviderDriverKind.make("cursor"),
      displayName: "Cursor",
      usageLimits: {
        ...base.usageLimits!,
        windows: windows.map((windowId) => ({
          ...window!,
          id: windowId,
          kind: "monthly" as const,
          label: windowId,
        })),
      },
    };
  };
  const providers = [
    cursor("cursor", ["totalPercentUsed"]),
    cursor("cursor_2", ["autoPercentUsed", "apiPercentUsed"]),
  ];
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
  await page.viewport(1280, 720);
  await screen.getByRole("button", { name: "Cursor 1" }).click();
  await screen.getByRole("button", { name: /60% left/ }).hover();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "All" }).hover({ force: true });
  await expect.poll(() => page.getByRole("dialog").elements().length).toBe(0);
});

it("shows one subscription at a time, told apart when both have the same name", async () => {
  const reset = "2026-01-03T00:00:00.000Z";
  const providers = [claude("claudeAgent", 88, reset), claude("claudeAgent_2", 25, reset)];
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
  await page.viewport(1280, 720);
  const segments = () => screen.getByRole("button", { name: /% left/ }).elements().length;
  expect(segments()).toBe(2);
  await screen.getByRole("button", { name: "Claude 2" }).click();
  await expect.poll(segments).toBe(1);
  await expect.element(screen.getByRole("button", { name: /75% left/ })).toBeInTheDocument();
  await screen.getByRole("button", { name: "All" }).click();
  await expect.poll(segments).toBe(2);
});
