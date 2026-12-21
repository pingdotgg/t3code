import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { isModelPickerOpen } from "../../modelPickerVisibility";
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
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

function DockedPicker() {
  const [model, setModel] = useState("original");
  return (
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
      effortColumn={<div>Effort</div>}
      onInstanceModelChange={(_, selected) => setModel(selected)}
    />
  );
}

function providerEntry(providerInstanceId: string, driver: string) {
  return {
    instanceId: ProviderInstanceId.make(providerInstanceId),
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
  };
}

function DockedPickerWithProviders() {
  const [model, setModel] = useState("original");
  const [showSecondProvider, setShowSecondProvider] = useState(false);
  const entries = deriveProviderInstanceEntries([
    providerEntry("codex", "codex"),
    ...(showSecondProvider ? [providerEntry("claudeAgent", "claudeAgent")] : []),
  ]);
  return (
    <>
      <button type="button" onClick={() => setShowSecondProvider(true)}>
        Add provider
      </button>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={entries}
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
        effortColumn={<div>Effort</div>}
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("keeps a docked picker mounted between opens and resets it", async () => {
  await using screen = await render(<DockedPicker />);
  expect(document.querySelector("[data-model-picker-content]")).toBeNull();
  const previousOverflow = document.body.style.overflow;

  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toHaveFocus();
  const firstInput = search.element();
  await search.fill("Target");
  await userEvent.keyboard("{Escape}");

  await expect.element(search).not.toBeVisible();
  expect(document.body.style.overflow).toBe(previousOverflow);
  expect(isModelPickerOpen()).toBe(false);

  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toHaveFocus();
  expect(search.element()).toBe(firstInput);
  await expect.element(search).toHaveValue("");
});

it("re-measures the provider marker when providers change while the docked picker is closed", async () => {
  await using screen = await render(<DockedPickerWithProviders />);
  await screen.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();
  const indicator = () =>
    document.querySelector<HTMLElement>("[data-model-picker-selected-indicator]");
  const selected = () =>
    document.querySelector<HTMLElement>('[data-model-picker-provider="codex"]');
  const expectedTop = () => {
    const item = selected();
    return item ? item.offsetTop + item.offsetHeight / 2 - 10 : null;
  };
  await vi.waitFor(() => {
    expect(Number.parseFloat(indicator()?.style.top ?? "")).toBeCloseTo(expectedTop() ?? NaN, 1);
  });

  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeVisible();
  await screen.getByRole("button", { name: "Add provider" }).click();
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await vi.waitFor(() => {
    expect(Number.parseFloat(indicator()?.style.top ?? "")).toBeCloseTo(expectedTop() ?? NaN, 1);
  });
});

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
    'button[aria-label="Choose model"]',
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
