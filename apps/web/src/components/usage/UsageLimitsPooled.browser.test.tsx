import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { ResetCreditDialog } from "./UsageLimits";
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

it.each([
  ["clicked", false],
  ["hovered, then clicked", true],
])("keeps a %s Codex popover when the pointer crosses the Claude bar", async (_, hoverFirst) => {
  const claudeProvider = claude("claudeAgent", 88, "2026-01-03T00:00:00.000Z");
  const codexProvider: ServerProvider = {
    ...claude("codex", 40, "2026-01-05T00:00:00.000Z"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
  };
  const providers = [codexProvider, claudeProvider].map((provider) => ({
    ...provider,
    usageLimits: { ...provider.usageLimits!, resetCredits: { availableCount: 1 } },
  }));

  await page.viewport(1280, 800);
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

  const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
  const codexBar = screen.getByRole("button", { name: /60% left/ }).first();
  if (hoverFirst) {
    await codexBar.hover();
    await expect.poll(() => panel()?.textContent).toContain("60%");
  }
  await codexBar.click();
  await expect.poll(() => panel()?.textContent).toContain("60%");

  // The popover covers the middle of the Claude bar, so cross its exposed end.
  const claudeBar = screen.getByRole("button", { name: /12% left/ }).first();
  await claudeBar.hover({
    position: { x: claudeBar.element().getBoundingClientRect().width - 20, y: 10 },
  });
  await page.getByRole("dialog").getByText("Signed in").last().hover();
  expect(panel()?.textContent).toContain("60%");
});

it("names the provider and account a reset credit is spent on", async () => {
  await using screen = await render(
    <ResetCreditDialog
      open
      onOpenChange={() => {}}
      provider="Codex"
      accountName="Work"
      accountEmail="work@example.com"
      choice={null}
      onConfirm={() => {}}
    />,
  );
  const dialog = page.getByRole("alertdialog", { name: "Use a reset credit for Codex?" });
  await expect.element(dialog.getByText("Work", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await dialog.getByRole("button", { name: "Toggle account label visibility" }).click();
  await expect.element(dialog.getByText("work@example.com")).toBeVisible();
});
