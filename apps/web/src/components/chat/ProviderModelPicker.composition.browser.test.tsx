import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ComposerModelPicker } from "./ComposerFooterControls";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({
  keybindings = [],
  onToggleModel,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  onToggleModel?: (instance: ProviderInstanceId, model: string) => void;
}) {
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
        {...(onToggleModel ? { onToggleModel } : {})}
        onInstanceModelChange={(_, selected) => setModel(selected)}
      />
    </>
  );
}

function DockedPicker() {
  const [selection, setSelection] = useState(
    createModelSelection(instanceId, "original", [{ id: "reasoningEffort", value: "high" }]),
  );
  const [several, setSeveral] = useState<ReadonlyArray<ModelSelection> | null>(null);
  const claude = ProviderInstanceId.make("claudeAgent");
  const entry = (id: ProviderInstanceId) => ({
    instanceId: id,
    driver: ProviderDriverKind.make(id),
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
  return (
    <ComposerModelPicker
      environmentId={null}
      activeInstanceId={selection.instanceId}
      model={selection.model}
      lockedProvider={null}
      instanceEntries={deriveProviderInstanceEntries([entry(instanceId), entry(claude)])}
      modelOptionsByInstance={
        new Map([
          [
            instanceId,
            [
              { slug: "original", name: "Original model" },
              { slug: "target", name: "Target model" },
            ],
          ],
          [claude, [{ slug: "only", name: "Only model" }]],
        ])
      }
      settingLabel="Model"
      effortColumn={
        <output aria-label="Selected models">
          {(several ?? [selection])
            .map(({ model, options }) => [model, ...(options ?? []).map(({ value }) => value)])
            .map((parts) => parts.join(" "))
            .join(", ")}
        </output>
      }
      multipleModelsEnabled
      multipleModelSelections={several}
      onMultipleModelSelectionsChange={setSeveral}
      selectedModelSelection={selection}
      onProviderModelSelect={(nextInstanceId, model, options) =>
        setSelection(createModelSelection(nextInstanceId, model, options?.selection?.options))
      }
    />
  );
}

it("selects a provider's only model when its tab opens beside the effort column", async () => {
  await using _screen = await render(<DockedPicker />);
  await page.getByRole("button", { name: "Model: Original model" }).click();
  const selected = page.getByRole("status", { name: "Selected models" });

  await page.getByRole("button", { name: "Claude" }).click();
  await expect.element(selected).toHaveTextContent("only");
  await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();

  // Two models leave a choice, so browsing back changes nothing.
  await page.getByRole("button", { name: "Codex" }).click();
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();
  await expect.element(selected).toHaveTextContent("only");
});

it("keeps the model a tab replaced when Shift-click adds the tab's only model", async () => {
  await using _screen = await render(<DockedPicker />);
  await page.getByRole("button", { name: "Model: Original model" }).click();
  const selected = page.getByRole("status", { name: "Selected models" });

  await page.getByRole("button", { name: "Claude" }).click();
  await expect.element(selected).toHaveTextContent("only");
  const only = page.getByRole("option", { name: /Only model/ });
  await only.click({ modifiers: ["Shift"] });
  await expect.element(selected).toHaveTextContent("original high, only");

  await only.click({ modifiers: ["Shift"] });
  await expect.element(selected).toHaveTextContent("original high");
});

it("keeps composition, modified and repeated keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await expect.element(page.getByRole("option", { name: /Target model/ })).toBeVisible();

  for (const nativeEvent of [
    { isComposing: true },
    { keyCode: 229 },
    { ctrlKey: true },
    { repeat: true },
  ]) {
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

it("toggles the highlighted model with Shift+Enter", async () => {
  const onToggleModel = vi.fn();
  await using _screen = await render(<Picker onToggleModel={onToggleModel} />);
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  const search = page.getByPlaceholder("Search models...");
  await search.fill("Target");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(onToggleModel).toHaveBeenCalledExactlyOnceWith(instanceId, "target", null);
  await expect.element(search).toBeVisible();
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
