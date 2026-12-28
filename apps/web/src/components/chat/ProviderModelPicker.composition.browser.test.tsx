import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { enrichProviderModelsFromPeers } from "../../state/sandbox.logic";
import { PortalContainerContext } from "../ui/portal-container";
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
        settingLabel="Fallback model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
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
  await page.getByRole("button", { name: "Fallback model: Target model" }).click();
  await expect.element(search).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
});

it("lets users pick any peer-enriched Antigravity model before signing in on a new sandbox", async () => {
  const macEnv = EnvironmentId.make("env-mac");
  const sandboxEnv = EnvironmentId.make("env-sandbox");
  const antigravityId = ProviderInstanceId.make("antigravity");
  const codexId = ProviderInstanceId.make("codex");
  const antigravityDriver = ProviderDriverKind.make("antigravity");
  const codexDriver = ProviderDriverKind.make("codex");

  const macAntigravity: ServerProvider = {
    instanceId: antigravityId,
    driver: antigravityDriver,
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.5.22",
    status: "ready",
    auth: { status: "authenticated", type: "oauth-personal" },
    checkedAt: "2026-12-08T00:00:00.000Z",
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: {},
      },
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        isCustom: false,
        capabilities: {},
      },
      {
        slug: "gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        isCustom: false,
        capabilities: {},
      },
    ],
    slashCommands: [],
    skills: [],
    setup: { canAuthenticate: true, canInstall: true },
  };
  const sandboxAntigravity: ServerProvider = {
    ...macAntigravity,
    status: "warning",
    auth: { status: "unknown", type: "oauth-personal" },
    message: "Antigravity is installed. Google account access is not checked yet.",
    models: [],
  };
  const sandboxCodex: ServerProvider = {
    instanceId: codexId,
    driver: codexDriver,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "0.159.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-08T00:00:00.000Z",
    models: [{ slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  };

  const enrichedProviders = enrichProviderModelsFromPeers({
    providers: [sandboxCodex, sandboxAntigravity],
    currentEnvironmentId: sandboxEnv,
    primaryEnvironmentId: macEnv,
    providersByEnvironment: new Map([
      [macEnv, [macAntigravity]],
      [sandboxEnv, [sandboxCodex, sandboxAntigravity]],
    ]),
  });
  const entries = deriveProviderInstanceEntries(enrichedProviders);
  const options = new Map(entries.map((entry) => [entry.instanceId, entry.models]));
  const onOpenProviderSetup = vi.fn();

  function PeerPicker() {
    const [selection, setSelection] = useState({
      instanceId: antigravityId,
      model: "gemini-4-neon",
    });
    return (
      <ProviderModelPicker
        environmentId={sandboxEnv}
        activeInstanceId={selection.instanceId}
        model={selection.model}
        lockedProvider={null}
        instanceEntries={entries}
        modelOptionsByInstance={options}
        onOpenProviderSetup={onOpenProviderSetup}
        onInstanceModelChange={(selectedInstanceId, model) =>
          setSelection({ instanceId: selectedInstanceId, model })
        }
      />
    );
  }

  await using screen = await render(<PeerPicker />);
  await screen.getByRole("button", { name: "Gemini 4 Neon", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /Gemini 4 Neon/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Claude Opus 4\.6/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /Gemini 3\.8 Flash/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Open provider setup" })).toBeVisible();

  await page.getByRole("option", { name: /Claude Opus 4\.6/ }).click();
  await expect
    .element(screen.getByRole("button", { name: "Claude Opus 4.6", exact: true }))
    .toBeVisible();

  await screen.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await page.getByRole("option", { name: /GPT-6 Astra/ }).click();
  await expect
    .element(screen.getByRole("button", { name: "GPT-6 Astra", exact: true }))
    .toBeVisible();

  await screen.getByRole("button", { name: "GPT-6 Astra", exact: true }).click();
  await page.getByRole("button", { name: /^Antigravity/ }).click();
  await expect.element(page.getByRole("option", { name: /Gemini 3\.8 Flash/ })).toBeVisible();
  await page.getByRole("option", { name: /Gemini 3\.8 Flash/ }).click();
  await expect
    .element(screen.getByRole("button", { name: "Gemini 3.8 Flash", exact: true }))
    .toBeVisible();

  await screen.getByRole("button", { name: "Gemini 3.8 Flash", exact: true }).click();
  await page.getByRole("button", { name: "Open provider setup" }).click();
  expect(onOpenProviderSetup).toHaveBeenCalledWith(antigravityId);
});

it("locks background scroll on the owning pop-out window instead of the main window", async () => {
  const popout = window.open("about:blank", "", "popup,width=640,height=480");
  if (popout === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popout.close() };

  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popout}>
        <PortalContainerContext value={popout.document.body}>
          <Picker />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.document.body,
    ),
  );

  const trigger = popout.document.querySelector<HTMLButtonElement>(
    'button[aria-label="Fallback model: Original model"]',
  );
  if (trigger === null) throw new Error("expected model picker trigger in pop-out");
  await act(() => trigger.click());
  const pickerContent = await vi.waitFor(() => {
    const node = popout.document.querySelector<HTMLElement>("[data-model-picker-content]");
    expect(node).not.toBeNull();
    return node!;
  });

  const PopoutWheelEvent = (popout as typeof window).WheelEvent;
  const wheel = (target: EventTarget, Wheel: typeof WheelEvent = PopoutWheelEvent) => {
    const event = new Wheel("wheel", { bubbles: true, cancelable: true, deltaY: 120 });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };

  expect(wheel(popout.document.body)).toBe(true);
  expect(popout.document.body.style.overflow).toBe("hidden");
  expect(wheel(pickerContent)).toBe(false);
  expect(wheel(document.body, WheelEvent)).toBe(false);
  expect(document.body.style.overflow).not.toBe("hidden");

  await act(() => trigger.click());
  await vi.waitFor(() =>
    expect(popout.document.querySelector("[data-model-picker-content]")).toBeNull(),
  );
  expect(wheel(popout.document.body)).toBe(false);
  expect(popout.document.body.style.overflow).toBe("");
});
