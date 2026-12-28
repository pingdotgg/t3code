import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

const defaultModels = [
  { slug: "original", name: "Original model" },
  { slug: "target", name: "Target model" },
];

function Picker({
  keybindings = [],
  models = defaultModels,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  models?: ReadonlyArray<{ slug: string; name: string; subProvider?: string }>;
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
        modelOptionsByInstance={new Map([[instanceId, models]])}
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

it("shows long model names and backend names in full", async () => {
  const east = "Company Azure OpenAI Gateway / Production East";
  const west = "Company Azure OpenAI Gateway / Production West";
  const longName = "DeepSeek V4.1 Flash 1017 Thinking Extended Context 128K";
  await using _screen = await render(
    <Picker
      models={[
        ...defaultModels,
        { slug: "east/gpt", name: "GPT-6", subProvider: east },
        { slug: "west/gpt", name: "GPT-6", subProvider: west },
        { slug: "long", name: longName, subProvider: "OpenCode Go" },
      ]}
    />,
  );
  await page.getByRole("button", { name: "Fallback model: Original model" }).click();
  await expect.element(page.getByRole("option", { name: /DeepSeek/ })).toBeVisible();

  const labels = [...document.querySelectorAll<HTMLElement>('[role="option"] :is(div, span)')]
    .filter((element) => !element.classList.contains("sr-only"))
    .filter((element) => [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE));
  expect(labels.map((label) => label.firstChild?.textContent)).toEqual(
    expect.arrayContaining([east, west, longName, "OpenCode Go"]),
  );
  for (const label of labels) {
    const row = label.closest('[role="option"]')!.getBoundingClientRect();
    const box = label.getBoundingClientRect();
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(getComputedStyle(label).textOverflow).not.toBe("ellipsis");
    expect(box.left).toBeGreaterThanOrEqual(row.left);
    expect(box.right).toBeLessThanOrEqual(row.right);
  }

  // Wrapped rows are taller, and the popup must still not resize between tabs.
  const picker = document.querySelector<HTMLElement>("[data-model-picker-content]")!;
  const height = picker.offsetHeight;
  await page.getByRole("button", { name: "Favorites" }).click();
  await expect.element(page.getByRole("option", { name: /DeepSeek/ })).not.toBeInTheDocument();
  expect(picker.offsetHeight).toBe(height);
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
