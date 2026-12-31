import "~/index.css";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { OwnerWindowContext } from "../../lib/ownerWindow";
import { act, render } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { PortalContainerContext } from "../ui/portal-container";
import { ThreadTeamStrip } from "./ThreadTeamStrip";
import { ProviderModelPicker } from "./ProviderModelPicker";

const instanceId = ProviderInstanceId.make("codex");

function Picker({
  keybindings = [],
  turns = false,
  onToggleModel,
}: {
  keybindings?: ResolvedKeybindingsConfig;
  turns?: boolean;
  onToggleModel?: (instance: ProviderInstanceId, model: string) => void;
}) {
  const [minutes, setMinutes] = useState(0);
  const [limit, setLimit] = useState(16);
  const [model, setModel] = useState("original");
  return (
    <>
      <output aria-label="Selected model">{model}</output>
      <ProviderModelPicker
        {...(turns
          ? {
              selectedModels: [
                { instanceId, model: "original" },
                { instanceId, model: "target" },
              ],
              multiModelMode: "turns" as const,
              onMultiModelModeChange: () => {},
              onTeamMaxTurnsChange: setLimit,
              teamMaxTurns: limit,
              teamDriverMinutes: minutes,
              onTeamDriverMinutesChange: setMinutes,
              onToggleModel: () => {},
              onPromoteDriver: () => {},
            }
          : {})}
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
  expect(onToggleModel).toHaveBeenCalledExactlyOnceWith(instanceId, "target");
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

it.each([420, 1280])("stacks the Driver timer below the turn limit at %ipx", async (width) => {
  await page.viewport(width, 720);
  await using _screen = await render(<Picker turns />);
  await page.getByRole("button", { name: /^Fallback model: Original model/ }).click();
  await page.getByRole("button", { name: "Max 16" }).click();
  const timer = page.getByRole("combobox", { name: "Driver timer" });
  await expect.element(timer).toHaveTextContent("Driver timer · Off");
  await timer.click();
  await page.getByRole("option", { name: "5 min", exact: true }).click();
  await expect.element(timer).toHaveTextContent("Driver timer · 5 min");
  const unlimited = page.getByRole("button", { name: "Unlimited" });
  await expect.element(unlimited).toBeVisible();
  const limitRect = unlimited.element().getBoundingClientRect();
  const timerRect = timer.element().getBoundingClientRect();
  expect(timerRect.top).toBeGreaterThanOrEqual(limitRect.bottom);
  expect(timerRect.left).toBe(limitRect.left);
  const modes = page
    .getByRole("group", { name: "Multi-agent mode" })
    .element()
    .getBoundingClientRect();
  const chips = document.querySelectorAll("[data-model-picker-role]");
  expect(chips).toHaveLength(2);
  for (const chip of chips) {
    const rect = chip.getBoundingClientRect();
    expect(rect.width).toBeGreaterThanOrEqual(128);
    if (width === 420) expect(rect.bottom).toBeLessThanOrEqual(modes.top);
  }
  await unlimited.click();
  await expect.element(page.getByRole("button", { name: "Max 4" })).toBeVisible();
});

it.each([420, 1280])("stacks the timer in expanded room settings at %ipx", async (width) => {
  await page.viewport(width, 720);
  await using _screen = await render(
    <ThreadTeamStrip
      teamMembers={[
        { instanceId, model: "Driver model" },
        { instanceId, model: "Review model" },
      ]}
      teamMode="turns"
      teamPeers={undefined}
      instanceEntries={[]}
      onOpenThread={() => {}}
      supportsTurns
      onTeamModeChange={() => {}}
      onTeamMaxTurnsChange={() => {}}
      onTeamDriverMinutesChange={() => {}}
    />,
  );
  await page.getByRole("button", { name: "Expand team details" }).click();
  const limit = page
    .getByRole("group", { name: "Maximum turns" })
    .element()
    .getBoundingClientRect();
  const timer = page
    .getByRole("combobox", { name: "Driver timer" })
    .element()
    .getBoundingClientRect();
  expect(timer.top).toBeGreaterThanOrEqual(limit.bottom);
  expect(timer.left).toBeLessThan(limit.right);
  expect(timer.right).toBeGreaterThan(limit.left);
});
