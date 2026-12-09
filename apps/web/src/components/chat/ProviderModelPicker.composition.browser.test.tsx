import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({ keybindings = [] }: { keybindings?: ResolvedKeybindingsConfig }) {
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ])}
        keybindings={keybindings}
        modelOptionsByInstance={
          new Map([
            [
              instanceId,
              [
                { slug: "original", name: "Original model" },
                { slug: "target", name: "Target model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const key of ["Enter", "Escape"]) {
      const event = new KeyboardEvent("keydown", {
        key,
        ...nativeEvent,
        bubbles: true,
        cancelable: true,
      });
      await act(() => search.element().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      await expect.element(search).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Selected model" }))
        .toHaveTextContent("original");
    }
  }

  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("shows each Codex account's own quota before choosing a model", async () => {
  const checkedAt = "2026-11-26T19:00:00.000Z";
  const entries = deriveProviderInstanceEntries(
    [21, 100].map((usedPercent, index) => ({
      instanceId: ProviderInstanceId.make(`codex-account-${index}`),
      driver: ProviderDriverKind.make("codex"),
      displayName: `Account ${index}`,
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt,
      models: [{ slug: "shared", name: "Shared model", isCustom: false, capabilities: {} }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "primary",
            kind: "session" as const,
            label: "Session",
            windowDurationMins: 300,
            usedPercent,
          },
          { id: "secondary", kind: "weekly" as const, label: "Weekly", usedPercent: 84 },
        ],
      },
    })),
  );
  const onChange = vi.fn();
  await using screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={entries[0]!.instanceId}
      model="shared"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map(entries.map((entry) => [entry.instanceId, entry.models]))}
      triggerAriaLabel="Choose account"
      onInstanceModelChange={onChange}
    />,
  );
  await screen.getByRole("button", { name: "Choose account" }).click();
  const firstAccount = page.getByRole("button", {
    name: "Account 0 · 5h: 79% left · Weekly: 16% left",
  });
  await expect.element(firstAccount.getByText("5h", { exact: true })).toBeVisible();
  await expect.element(firstAccount.getByText("Weekly", { exact: true })).toBeVisible();
  await expect.element(firstAccount.getByText("79%", { exact: true })).toBeVisible();
  const usage = page.getByRole("group", { name: "Usage limits" });
  await expect.element(usage.getByText("Account 0", { exact: true })).toBeVisible();
  await expect.element(usage.getByText("79% left", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Account 1 · 5h: 0% left · Weekly: 16% left" }).click();
  await expect.element(usage.getByText("Account 1", { exact: true })).toBeVisible();
  await expect.element(usage.getByText("0% left", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Shared model/ })).toBeVisible();
  expect(onChange).not.toHaveBeenCalled();
});
