import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { isModelPickerOpen } from "../../modelPickerVisibility";
import { deriveProviderInstanceEntries } from "../../providerInstances";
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

const secondInstanceId = ProviderInstanceId.make("claude");

function providerSnapshot(id: ProviderInstanceId, driver: string) {
  return {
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
  };
}

function DockedPicker() {
  const [model, setModel] = useState("original");
  const [secondProvider, setSecondProvider] = useState(false);
  return (
    <>
      <output aria-label="Docked model">{model}</output>
      <button type="button" onClick={() => setModel("target")}>
        Switch to target
      </button>
      <button type="button" onClick={() => setSecondProvider(true)}>
        Enable second provider
      </button>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        instanceEntries={deriveProviderInstanceEntries([
          ...(secondProvider ? [providerSnapshot(secondInstanceId, "claudeAgent")] : []),
          providerSnapshot(instanceId, "codex"),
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
            [secondInstanceId, [{ slug: "other", name: "Other model" }]],
          ])
        }
        triggerAriaLabel="Choose model"
        effortColumn={<div>Effort</div>}
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

it("mounts a docked picker's next open while closed, in its opening state", async () => {
  await using screen = await render(<DockedPicker />);
  const trigger = screen.getByRole("button", { name: "Choose model" });
  const search = page.getByPlaceholder("Search models...");
  const highlighted = () => document.querySelector("[data-highlighted]")?.textContent ?? null;
  expect(document.querySelector("[data-model-picker-content]")).toBeNull();

  await trigger.click();
  await expect.element(search).toHaveFocus();
  await expect.poll(highlighted).toContain("Original model");
  expect(document.body.style.overflow).toBe("hidden");
  expect(isModelPickerOpen()).toBe(true);
  await search.fill("Target");
  await expect.poll(highlighted).toContain("Target model");
  await userEvent.keyboard("{Escape}");

  await expect.element(search).not.toBeVisible();
  await expect.element(search).toHaveValue("");
  expect(document.body.style.overflow).toBe("");
  expect(isModelPickerOpen()).toBe(false);

  await trigger.click();
  await expect.element(search).toHaveFocus();
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();
  await expect.poll(highlighted).toContain("Original model");
  expect(isModelPickerOpen()).toBe(true);
});

it("opens on the thread's model after it changed while the docked picker was closed", async () => {
  await using screen = await render(<DockedPicker />);
  const trigger = screen.getByRole("button", { name: "Choose model" });
  const search = page.getByPlaceholder("Search models...");
  const highlighted = () => document.querySelector("[data-highlighted]")?.textContent ?? null;

  await trigger.click();
  await expect.element(search).toHaveFocus();
  await expect.poll(highlighted).toContain("Original model");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeVisible();
  await expect.element(search).toHaveValue("");

  // A closed picker does no work when the thread's model changes, as on a thread switch.
  const hiddenSearch = search.element();
  await screen.getByRole("button", { name: "Switch to target" }).click();
  await expect
    .element(screen.getByRole("status", { name: "Docked model" }))
    .toHaveTextContent("target");
  expect(search.element()).toBe(hiddenSearch);
  await trigger.click();
  await expect.element(search).toHaveFocus();
  await expect.poll(highlighted).toContain("Target model");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("status", { name: "Docked model" }))
    .toHaveTextContent("target");
});

it("places the provider marker on reopen after the providers changed while closed", async () => {
  await using screen = await render(<DockedPicker />);
  const trigger = screen.getByRole("button", { name: "Choose model" });
  const search = page.getByPlaceholder("Search models...");
  const markerOffsetFromSelected = () => {
    const marker = document.querySelector<HTMLElement>("[data-model-picker-selected-indicator]");
    const selected = document.querySelector<HTMLElement>(
      `[data-model-picker-provider="${instanceId}"]`,
    );
    if (!marker || !selected) return null;
    const markerRect = marker.getBoundingClientRect();
    const selectedRect = selected.getBoundingClientRect();
    return Math.round(
      markerRect.top + markerRect.height / 2 - (selectedRect.top + selectedRect.height / 2),
    );
  };

  await trigger.click();
  await expect.element(search).toHaveFocus();
  await expect.poll(markerOffsetFromSelected).toBe(0);
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeVisible();

  await screen.getByRole("button", { name: "Enable second provider" }).click();
  await trigger.click();
  await expect.element(search).toHaveFocus();
  await expect.poll(markerOffsetFromSelected).toBe(0);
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
