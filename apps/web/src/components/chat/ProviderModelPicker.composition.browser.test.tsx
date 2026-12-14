import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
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

it("greys out a provider the caller rules out and names the reason", async () => {
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const provider = (id: ProviderInstanceId, driver: string) => ({
    instanceId: id,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={claudeId}
      model="opus"
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([
        provider(instanceId, "codex"),
        provider(claudeId, "claudeAgent"),
      ])}
      modelOptionsByInstance={
        new Map([
          [instanceId, [{ slug: "gpt", name: "GPT model" }]],
          [claudeId, [{ slug: "opus", name: "Opus model" }]],
        ])
      }
      triggerAriaLabel="Choose model"
      getInstanceDisabledReason={(id) =>
        id === instanceId ? "Bots cannot use this provider" : null
      }
      onInstanceModelChange={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  const rail = page.getByRole("button", { name: "Bots cannot use this provider" });
  await expect.element(rail).toBeDisabled();
});

it("names every provider in the rail, including one drawn with the generic ACP mark", async () => {
  const claudeId = ProviderInstanceId.make("claudeAgent");
  const replayId = ProviderInstanceId.make("devReplay");
  const provider = (id: ProviderInstanceId, driver: string, displayName?: string) => ({
    instanceId: id,
    driver: ProviderDriverKind.make(driver),
    ...(displayName === undefined ? {} : { displayName }),
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  });
  await using _screen = await render(
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={claudeId}
      model="opus"
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([
        provider(instanceId, "codex"),
        provider(claudeId, "claudeAgent"),
        provider(replayId, "acpRegistry", "Replay (dev)"),
      ])}
      modelOptionsByInstance={
        new Map([
          [instanceId, [{ slug: "gpt", name: "GPT model" }]],
          [claudeId, [{ slug: "opus", name: "Opus model" }]],
          [replayId, [{ slug: "replay", name: "Replay model" }]],
        ])
      }
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Choose model" }).click();
  const rail = page.getByRole("toolbar", { name: "Providers" });
  for (const name of ["Favorites", "Codex", "Claude", "Replay (dev)"]) {
    await expect.element(rail.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await userEvent.hover(rail.getByRole("button", { name: "Replay (dev)" }));
  const tooltip = page.getByText("Replay (dev)", { exact: true });
  await expect.element(tooltip).toBeVisible();
  expect(tooltip.element().closest('[data-slot="tooltip-popup"]')).not.toBeNull();
});
