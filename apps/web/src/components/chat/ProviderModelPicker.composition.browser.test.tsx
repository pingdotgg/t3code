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
import { isMacPlatform } from "../../lib/utils";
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

function MultiSelectPicker() {
  const [model, setModel] = useState("original");
  const [selectedModels, setSelectedModels] = useState<
    ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }> | undefined
  >(undefined);

  const toggleModel = (targetInstanceId: ProviderInstanceId, targetModel: string) => {
    const current = selectedModels ?? [{ instanceId, model }];
    const exists = current.some(
      (selection) => selection.instanceId === targetInstanceId && selection.model === targetModel,
    );
    const next = exists
      ? current.filter(
          (selection) =>
            !(selection.instanceId === targetInstanceId && selection.model === targetModel),
        )
      : [...current, { instanceId: targetInstanceId, model: targetModel }];
    if (next.length > 1) {
      setSelectedModels(next);
    } else {
      setSelectedModels(undefined);
      setModel(next[0]?.model ?? model);
    }
  };

  return (
    <>
      <output aria-label="Selected models">
        {(selectedModels ?? [{ instanceId, model }]).map((selection) => selection.model).join(",")}
      </output>
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model={model}
        {...(selectedModels ? { selectedModels } : {})}
        onToggleModel={toggleModel}
        getModelDisabledReason={(_, model) =>
          model === "disabled" ? "Disabled model in this test" : null
        }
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
                { slug: "third", name: "Third model" },
                { slug: "disabled", name: "Disabled model" },
              ],
            ],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={(_, selected) => {
          setSelectedModels(undefined);
          setModel(selected);
        }}
      />
    </>
  );
}

it("toggles multiple models with Shift, Command, or Control on click and Enter", async () => {
  await using screen = await render(<MultiSelectPicker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder(/Search models\.\.\.|搜索模型…/);
  const selected = screen.getByRole("status", { name: "Selected models" });
  const originalOption = page.getByRole("option", { name: /Original model/ });
  const targetOption = page.getByRole("option", { name: /Target model/ });
  const thirdOption = page.getByRole("option", { name: /Third model/ });
  const disabledOption = page.getByRole("option", { name: /Disabled model/ });

  await expect.element(targetOption).toBeVisible();
  await expect.element(selected).toHaveTextContent("original");

  // Command-click adds a model while keeping the picker open.
  await targetOption.click({ modifiers: ["Meta"] });
  await expect.element(selected).toHaveTextContent("original,target");
  await expect.element(search).toBeVisible();

  // Shift-click adds another model.
  await thirdOption.click({ modifiers: ["Shift"] });
  await expect.element(selected).toHaveTextContent("original,target,third");
  await expect.element(search).toBeVisible();

  // Command-click on an already selected model removes it.
  await targetOption.click({ modifiers: ["Meta"] });
  await expect.element(selected).toHaveTextContent("original,third");

  // Platform primary modifier click (Command on macOS, Control on Windows/Linux) also toggles.
  const primaryModifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await thirdOption.click({ modifiers: [primaryModifier] });
  await expect.element(selected).toHaveTextContent("original");

  // Command-click on the only selected model keeps it selected and the picker open.
  await search.fill("Original");
  await expect.element(search).toHaveFocus();
  await originalOption.click({ modifiers: ["Meta"] });
  await expect.element(selected).toHaveTextContent("original");
  await expect.element(search).toBeVisible();
  await expect.element(search).toHaveFocus();

  // Command+Enter toggles the highlighted model from search.
  await search.fill("Target");
  await expect.element(thirdOption).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(targetOption).toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
  await expect.element(selected).toHaveTextContent("original,target");
  await expect.element(search).toBeVisible();

  // Control+Enter toggles it back off.
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(selected).toHaveTextContent("original");
  await expect.element(search).toBeVisible();

  // Shift+Enter adds it back, keeping the multi-model selection.
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(selected).toHaveTextContent("original,target");
  await expect.element(search).toBeVisible();

  // A regular click on a selected model leaves multi-select, keeps only that model, and closes.
  await targetOption.click();
  await expect.element(selected).toHaveTextContent("target");
  await expect.element(search).not.toBeInTheDocument();

  // A disabled model cannot join the multi-selection.
  await page.getByRole("button", { name: "Choose model" }).click();
  await expect.element(search).toBeVisible();
  await search.fill("Disabled");
  await expect.element(disabledOption).toBeVisible();
  await expect.element(disabledOption).toHaveAttribute("aria-disabled", "true");
  // Playwright refuses to click a disabled control, so dispatch the modified click directly.
  await act(() =>
    disabledOption
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })),
  );
  await expect.element(selected).toHaveTextContent("target");
  await expect.element(search).toBeVisible();
});

it("keeps composition keys out of model selection and dismissal", async () => {
  await using screen = await render(<Picker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const search = page.getByPlaceholder(/Search models\.\.\.|搜索模型…/);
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

it("keeps docked model rows horizontally stable without spurious overflow on 6 rows or jitter while scrolling", async () => {
  const secondInstanceId = ProviderInstanceId.make("claudeAgent");
  const sixModels = Array.from({ length: 6 }, (_, index) => ({
    slug: `codex-model-${index + 1}`,
    name: `Codex Model ${index + 1}`,
  }));
  const tenModels = Array.from({ length: 10 }, (_, index) => ({
    slug: `claude-model-${index + 1}`,
    name: `Claude Model ${index + 1}`,
  }));

  function DockedPicker() {
    return (
      <ProviderModelPicker
        environmentId={null}
        activeInstanceId={instanceId}
        model="codex-model-1"
        lockedProvider={null}
        effortColumn={<div>Effort</div>}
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
          {
            instanceId: secondInstanceId,
            driver: ProviderDriverKind.make("claudeAgent"),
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
            [instanceId, sixModels],
            [secondInstanceId, tenModels],
          ])
        }
        triggerAriaLabel="Choose model"
        onInstanceModelChange={() => {}}
      />
    );
  }

  await using _screen = await render(<DockedPicker />);
  await page.getByRole("button", { name: "Choose model" }).click();
  const firstCodexOption = page.getByRole("option", { name: /Codex Model 1\b/ });
  await expect.element(firstCodexOption).toBeVisible();
  const listbox = page.getByRole("listbox").element();
  const scroller = listbox.firstElementChild as HTMLElement;

  // 6 docked rows fit without a micro-overflow scrollbar or horizontal jump on scroll.
  await vi.waitFor(() => {
    expect(scroller.clientHeight).toBeGreaterThan(0);
    expect(scroller.scrollHeight).toBeLessThanOrEqual(scroller.clientHeight + 1);
  });
  const insetBefore =
    scroller.getBoundingClientRect().right -
    firstCodexOption.element().getBoundingClientRect().right;
  await act(() => {
    scroller.scrollTop = 4;
    scroller.dispatchEvent(new Event("scroll"));
  });
  const insetAfterScroll =
    scroller.getBoundingClientRect().right -
    firstCodexOption.element().getBoundingClientRect().right;
  expect(Math.abs(insetAfterScroll - insetBefore)).toBeLessThanOrEqual(0.5);
  expect(scroller.classList.contains("scrollbar-gutter-stable")).toBe(false);

  // Switching to a 10-row provider tab at the same max height updates overflow before scrolling
  // and keeps the right edge steady from scrollTop=0 through scroll and back.
  await page.getByRole("button", { name: /Claude/i }).click();
  const thirdClaudeOption = page.getByRole("option", { name: /Claude Model 3\b/ });
  await expect.element(thirdClaudeOption).toBeVisible();
  await vi.waitFor(() => {
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight + 1);
    expect(scroller.classList.contains("scrollbar-gutter-stable")).toBe(true);
  });
  const insetAtTop =
    scroller.getBoundingClientRect().right -
    thirdClaudeOption.element().getBoundingClientRect().right;
  await act(() => {
    scroller.scrollTop = 40;
    scroller.dispatchEvent(new Event("scroll"));
  });
  await vi.waitFor(() => {
    expect(scroller.className).toContain("virtualized-scroll-fade");
  });
  const insetScrolled =
    scroller.getBoundingClientRect().right -
    thirdClaudeOption.element().getBoundingClientRect().right;
  expect(Math.abs(insetScrolled - insetAtTop)).toBeLessThanOrEqual(0.5);
  await act(() => {
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
  });
  const insetReturned =
    scroller.getBoundingClientRect().right -
    thirdClaudeOption.element().getBoundingClientRect().right;
  expect(Math.abs(insetReturned - insetAtTop)).toBeLessThanOrEqual(0.5);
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
