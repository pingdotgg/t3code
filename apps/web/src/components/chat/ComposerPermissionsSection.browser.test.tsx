import type { RuntimeMode } from "@t2code/contracts/providerPolicy";
import { useRef, useState, type ReactNode } from "react";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { ComposerHandleContext, type ComposerHandleRef } from "../../composerHandleContext";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerContextPermissions } from "../ComposerContextPermissions";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { PortalContainerContext } from "../ui/portal-container";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { focusRequestedPermission, markOpenToEffort, markOpenToPermissions, useComposerMenuProps } from "./composerEventScope";
import { ComposerFooterModeControls, ComposerPermissionsSection } from "./ComposerFooterControls";
import { ComposerPickerFooter } from "./ComposerModelEffort";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";

const options = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));

// Mirrors the overflow menu: mode radio items first, then the Permissions section.
function OverflowMenu({ modeItems = true }: { modeItems?: boolean }) {
  const [interaction, setInteraction] = useState("plan");
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  const composerMenuProps = useComposerMenuProps();
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Menu onOpenChangeComplete={(open) => focusRequestedPermission(open, triggerRef.current)}>
        <MenuTrigger ref={triggerRef}>More</MenuTrigger>
        <MenuPopup {...composerMenuProps}>
          {modeItems ? (
            <MenuRadioGroup value={interaction} onValueChange={setInteraction}>
              <MenuRadioItem value="default">Chat</MenuRadioItem>
              <MenuRadioItem value="plan">Plan</MenuRadioItem>
            </MenuRadioGroup>
          ) : null}
          <ComposerPermissionsSection
            runtimeMode={mode}
            runtimeModeOptions={options}
            onRuntimeModeChange={setMode}
          />
        </MenuPopup>
      </Menu>
      <p role="status">{mode}</p>
    </>
  );
}

it("reaches Permissions with arrow keys, previews, and picks with Enter", async () => {
  await using screen = await render(<OverflowMenu modeItems={false} />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: "More" });
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const supervised = page.getByRole("menuitemradio", { name: "Supervised" });
  await expect.element(supervised).toHaveFocus();
  await expect
    .element(supervised)
    .toHaveAccessibleDescription("Ask before commands and file changes.");

  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Auto-accept edits" }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio", { name: "Supervised" })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("auto-accept-edits");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Supervised" }))
    .not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it("reaches Permissions from the mode items with arrow keys, previews, and picks with Enter", async () => {
  await using screen = await render(<OverflowMenu />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: "More" });
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitemradio", { name: "Chat" })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  const supervised = page.getByRole("menuitemradio", { name: "Supervised" });
  await expect.element(supervised).toHaveFocus();
  await expect
    .element(supervised)
    .toHaveAccessibleDescription("Ask before commands and file changes.");

  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Auto-accept edits" }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio", { name: "Supervised" })).toHaveFocus();

  await userEvent.keyboard("{ArrowUp}");
  await expect.element(page.getByRole("menuitemradio", { name: "Plan" })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("auto-accept-edits");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Supervised" }))
    .not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it("marks the current mode as checked and closes on Escape", async () => {
  await using screen = await render(<OverflowMenu />, { router: false }); // no routes involved
  await userEvent.tab();
  await userEvent.keyboard("{ArrowDown}");
  const fullAccess = page.getByRole("menuitemradio", { name: "Full access" });
  await expect.element(fullAccess).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(fullAccess).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "More" })).toHaveFocus();
});

// The real composer menu focus rule (useComposerMenuProps), with a stub composer handle.
function withComposer(children: ReactNode) {
  const handle = { focusAtEnd: vi.fn() };
  const ref = { current: handle } as unknown as ComposerHandleRef;
  return { handle, ui: <ComposerHandleContext value={ref}>{children}</ComposerHandleContext> };
}

it("returns focus to the editor after a pick", async () => {
  const { handle, ui } = withComposer(<OverflowMenu />);
  await using screen = await render(ui, { router: false }); // no routes involved
  await userEvent.tab();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitemradio", { name: "Chat" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("approval-required");
  await vi.waitFor(() => expect(handle.focusAtEnd).toHaveBeenCalled());
});

// Mirrors the model picker: a composer popover whose footer nests the Permissions menu.
function PickerWithPermissions() {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  const composerMenuProps = useComposerMenuProps();
  return (
    <>
      <p>Timeline</p>
      <Popover>
        <PopoverTrigger>Model</PopoverTrigger>
        <PopoverPopup {...composerMenuProps}>
          <ComposerPickerFooter
            traits={null}
            runtimeMode={mode}
            runtimeModeOptions={options}
            onRuntimeModeChange={setMode}
          />
        </PopoverPopup>
      </Popover>
    </>
  );
}

it("on a touch tablet, tapping outside the Permissions menu leaves the editor unfocused", async () => {
  const realMatchMedia = window.matchMedia.bind(window);
  using _touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  const { handle, ui } = withComposer(<PickerWithPermissions />);
  await using screen = await render(ui, { router: false }); // no routes involved
  await userEvent.click(screen.getByRole("button", { name: "Model" }));
  await userEvent.click(page.getByRole("button", { name: "Permissions: Full access" }));
  const fullAccess = page.getByRole("menuitemradio", { name: "Full access" });
  await expect.element(fullAccess).toBeInTheDocument();
  const permissionsTrigger = page.getByRole("button", { name: "Permissions: Full access" });
  // The first outside tap closes the Permissions menu, the second the picker around it.
  await userEvent.click(document.body, { position: { x: 1, y: 1 } });
  await expect.element(fullAccess).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("Timeline"));
  await expect.element(permissionsTrigger).not.toBeInTheDocument();
  // Focusing the editor after a tap opens the on-screen keyboard on Android tablets.
  expect(handle.focusAtEnd).not.toHaveBeenCalled();
});

it("opens on the checked permission when composer.mode marked the trigger", async () => {
  await using screen = await render(<OverflowMenu />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: "More" });
  markOpenToPermissions(trigger.element() as HTMLElement);
  await userEvent.click(trigger);
  await expect.element(page.getByRole("menuitemradio", { name: "Full access" })).toHaveFocus();

  // The mark is used once: a plain reopen lands on the menu's usual first focus.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("menuitemradio", { name: "Full access" })).not.toHaveFocus();
});

// Mirrors ComposerControlsBar: the chip shows only while the mode differs from the default.
function PermissionsChip() {
  const [mode, setMode] = useState<RuntimeMode>("approval-required");
  return (
    <div data-slot="composer-shell">
      <button type="button" data-composer-shortcut="composer.effort composer.mode">
        Model
      </button>
      {mode === "full-access" ? null : (
        <ComposerFooterModeControls
          showInteractionModeToggle={false}
          interactionMode="default"
          runtimeMode={mode}
          runtimeModeOptions={options}
          accessDisplay="label"
          onToggleInteractionMode={() => {}}
          onRuntimeModeChange={setMode}
        />
      )}
    </div>
  );
}

it("returns focus to the editor when picking the default hides the chip", async () => {
  const { handle, ui } = withComposer(<PermissionsChip />);
  await using screen = await render(ui, { router: false }); // no routes involved
  await userEvent.click(screen.getByRole("button", { name: "Permissions: Supervised" }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Full access" }));
  await vi.waitFor(() => expect(handle.focusAtEnd).toHaveBeenCalled());
  await expect.element(screen.getByRole("button", { name: "Model" })).not.toHaveFocus();
});

function ContextPermissions() {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  return (
    <ComposerContextPermissions
      environmentId={null}
      runtimeMode={mode}
      supportedRuntimeModes={["approval-required", "full-access"]}
      instanceId={undefined}
      cwd={null}
      onRuntimeModeChange={setMode}
    />
  );
}

it("reaches Permissions with arrow keys, previews, and picks with Enter", async () => {
  await using screen = await render(<OverflowMenu />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: "More" });
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const supervised = page.getByRole("menuitemradio", { name: "Supervised" });
  await expect.element(supervised).toHaveFocus();
  await expect
    .element(supervised)
    .toHaveAccessibleDescription("Ask before commands and file changes.");

  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Auto-accept edits" }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio", { name: "Supervised" })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("auto-accept-edits");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Supervised" }))
    .not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it("opens permissions directly from the context strip and applies a supported mode", async () => {
  await using screen = await render(<ContextPermissions />, { router: false }); // no routes involved
  await userEvent.click(screen.getByRole("button", { name: "Permissions: Full access" }));
  await expect
    .element(page.getByRole("menuitemradio", { name: "Full access" }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Auto", exact: true }))
    .not.toBeInTheDocument();
  await userEvent.click(page.getByRole("menuitemradio", { name: "Supervised" }));
  const trigger = screen.getByRole("button", { name: "Permissions: Supervised" });
  await expect.element(trigger).toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Supervised" }))
    .not.toBeInTheDocument();
  await userEvent.click(trigger);
  await expect
    .element(page.getByRole("menuitemradio", { name: "Supervised" }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
});

it("focuses the checked permission and navigates with Left and Right arrows in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <OverflowMenu />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const trigger = popoutWindow.document.querySelector<HTMLButtonElement>("button");
  if (trigger === null) throw new Error("expected pop-out menu trigger");
  markOpenToPermissions(trigger);
  await act(async () => {
    trigger.click();
  });

  await vi.waitFor(() => {
    expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Full access");
  });

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowLeft");
  expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Auto");

  await press("ArrowRight");
  expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Full access");
  });

const instanceId = ProviderInstanceId.make("codex");
const entries = deriveProviderInstanceEntries([
  {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "model-a", name: "Model A", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  },
]);
const modelOptions = new Map(entries.map((entry) => [entry.instanceId, entry.models]));

function Picker() {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  return (
    <ProviderModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="model-a"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={modelOptions}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={() => {}}
      effortColumn={
        <button type="button" role="radio" aria-checked="true" data-effort-row data-effort-level>
          Medium
        </button>
      }
      footer={
        <ComposerPickerFooter
          traits={null}
          runtimeMode={mode}
          runtimeModeOptions={options}
          onRuntimeModeChange={setMode}
        />
      }
    />
  );
}

it("closes the nested Permissions menu when composer.effort moves focus to effort", async () => {
  await using screen = await render(<Picker />);
  const trigger = screen.getByRole("button", { name: "Choose model" });
  await userEvent.click(trigger);
  await expect.element(page.getByPlaceholder("Search models...")).toHaveFocus();

  const triggerElement = trigger.element() as HTMLButtonElement;
  triggerElement.focus({ preventScroll: true });
  markOpenToPermissions(triggerElement);
  triggerElement.click();

  const fullAccess = page.getByRole("menuitemradio", { name: "Full access" });
  await expect.element(fullAccess).toHaveFocus();

  triggerElement.focus({ preventScroll: true });
  markOpenToEffort(triggerElement);
  triggerElement.click();

  await expect.element(fullAccess).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Medium" })).toHaveFocus();
});

it("closes the nested Permissions menu on Tab and returns focus to its trigger", async () => {
  await using screen = await render(<Picker />);
  await userEvent.click(screen.getByRole("button", { name: "Choose model" }));
  const permissionsTrigger = page.getByRole("button", { name: "Permissions: Full access" });
  await userEvent.click(permissionsTrigger);
  const fullAccess = page.getByRole("menuitemradio", { name: "Full access" });
  await expect.element(fullAccess).toHaveFocus();

  await userEvent.tab();

  await expect.element(fullAccess).not.toBeInTheDocument();
  await expect.element(permissionsTrigger).toHaveFocus();
});
