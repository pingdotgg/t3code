import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProviderAccountSection } from "./ProviderAccountSection";

const instanceId = ProviderInstanceId.make("claude_api");

const snapshot = (type: string): ServerProvider => ({
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", type },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

const section = (
  instance: ProviderInstanceConfig,
  liveProvider: ServerProvider | undefined,
  onUpdate: (next: ProviderInstanceConfig) => Promise<boolean>,
) => (
  <ProviderAccountSection
    instanceId={instanceId}
    instance={instance}
    liveProvider={liveProvider}
    displayName="Work API"
    environmentId={undefined}
    readOnly={false}
    onUpdate={onUpdate}
  />
);

const claude = (overrides: Partial<ProviderInstanceConfig> = {}): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Work API",
  ...overrides,
});

it("offers automated spending only on an API account, off by default, and asks before turning it on", async () => {
  const onUpdate = vi.fn(async () => true);
  await using _ = await render(section(claude(), snapshot("apiKey"), onUpdate));

  const spending = page.getByRole("switch", { name: "Allow automated spending on Work API" });
  await expect.element(spending).not.toBeChecked();
  await expect.element(page.getByText("API, billed per use")).toBeVisible();
  await expect
    .element(page.getByRole("switch", { name: "Automatic routing for Work API" }))
    .not.toBeChecked();

  await spending.click();
  // No confirmation was given, so nothing is saved.
  expect(onUpdate).not.toHaveBeenCalled();
});

it("revokes spending without touching routing or the name", async () => {
  const onUpdate = vi.fn(async (_next: ProviderInstanceConfig) => true);
  await using _ = await render(
    section(
      claude({ apiSpendingAuthorized: true, autoRouting: true, routingPriority: 1 }),
      snapshot("apiKey"),
      onUpdate,
    ),
  );

  await page.getByRole("switch", { name: "Allow automated spending on Work API" }).click();
  expect(onUpdate).toHaveBeenCalledWith({
    driver: "claudeAgent",
    displayName: "Work API",
    autoRouting: true,
    routingPriority: 1,
  });
});

it("hides spending on a subscription and keeps routing eligibility separate", async () => {
  const onUpdate = vi.fn(async (_next: ProviderInstanceConfig) => true);
  await using _ = await render(section(claude(), snapshot("max"), onUpdate));

  await expect.element(page.getByText("Subscription")).toBeVisible();
  await expect
    .element(page.getByRole("switch", { name: "Allow automated spending on Work API" }))
    .not.toBeInTheDocument();

  await page.getByRole("switch", { name: "Automatic routing for Work API" }).click();
  expect(onUpdate).toHaveBeenCalledWith({
    driver: "claudeAgent",
    displayName: "Work API",
    autoRouting: true,
  });
});

it("lets the user declare billing the sign-in does not show", async () => {
  await using _ = await render(
    section(claude({ billing: "api" }), snapshot("customEndpoint"), async () => true),
  );

  await expect.element(page.getByRole("combobox", { name: "Billing for Work API" })).toBeVisible();
  await expect
    .element(page.getByRole("switch", { name: "Allow automated spending on Work API" }))
    .toBeVisible();
});
