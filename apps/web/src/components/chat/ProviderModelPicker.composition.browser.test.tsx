import "~/index.css";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import { ComposerEffortColumn } from "./ComposerModelEffort";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({
  keybindings = [],
  composer = false,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  composer?: boolean;
}) {
  const [model, setModel] = useState("original");
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const effort = composer ? (
    <ComposerEffortColumn
      traits={{
        provider: ProviderDriverKind.make("codex"),
        instanceId,
        model,
        models: [
          {
            slug: model,
            name: model,
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                {
                  id: "reasoning_effort",
                  label: "Reasoning effort",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: [
                    { id: "low", label: "Low" },
                    { id: "medium", label: "Medium" },
                    ...(model === "target" ? [{ id: "high", label: "High" }] : []),
                  ],
                },
              ],
            }),
          },
        ],
        modelOptions: options,
        onModelOptionsChange: (next) => setOptions(next ?? []),
      }}
    />
  ) : undefined;
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        isComposerOwned={composer}
        effortColumn={effort}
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

it("opens the warm runway directly from the composer and keeps model options in sync", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  await page.viewport(1100, 780);
  await using screen = await render(<Picker composer />);
  const trigger = page.getByRole("button", { name: "Choose model" });
  const stage = () => document.querySelector("[data-runway-stage]");
  await vi.waitFor(() => expect(stage()?.getAttribute("aria-busy")).toBe("false"), {
    timeout: 8000,
  });
  const frame = stage()?.querySelector("iframe");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Model Picker" });
  await expect.element(dialog).toBeVisible();
  await expect.element(page.getByPlaceholder("Search models...")).toBeVisible();
  await expect
    .element(dialog.getByRole("button", { name: "Add to favorites" }).first())
    .toBeVisible();
  const portraits = document.querySelectorAll<HTMLImageElement>("[data-runway-card] img");
  expect(portraits).toHaveLength(2);
  expect(new Set(Array.from(portraits, (image) => image.src)).size).toBe(2);
  expect(document.querySelector("[data-runway-card][aria-pressed=true] img")).toBe(portraits[0]);
  const high = dialog.getByRole("radio", { name: "High" });
  await expect.element(high).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  expect(document.querySelector("[data-runway-card][aria-pressed=true] img")).toBe(portraits[1]);
  const highButton = high.element();
  if (!(highButton instanceof HTMLElement)) throw new Error("Missing picker control");
  await act(() => highButton.click());
  await expect.element(high).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status", { name: "Selected model" }))
    .toHaveTextContent("target");
  const triggerButton = trigger.element();
  if (!(triggerButton instanceof HTMLElement)) throw new Error("Missing picker control");
  await act(() => triggerButton.click());
  expect(stage()?.querySelector("iframe")).toBe(frame);
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});
