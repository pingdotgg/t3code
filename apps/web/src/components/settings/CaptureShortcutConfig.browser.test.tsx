import { RegistryContext } from "@effect/atom-react";
import type { DesktopCaptureConfigPreview, DesktopSnapShotState } from "@t3tools/contracts/ipc";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { primaryServerKeybindingsAtom } from "../../state/server";
import { act, render } from "../../../test/render";

const bridge = vi.hoisted(() => ({
  previewSnapShotConfig: vi.fn(),
  applySnapShotConfig: vi.fn(),
  setSnapShotShortcutSuppressed: vi.fn(),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock(import("../../lib/desktopSnapShot"), async (original) => ({
  ...(await original()),
  getDesktopSnapShotBridge: () => bridge as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

import { CaptureShortcutConfig } from "./CaptureShortcutConfig";

const preview: DesktopCaptureConfigPreview = {
  id: "approved-snapshot",
  path: "/config/niri/config.kdl",
  resolvedPath: "/config/niri/config.kdl",
  before: "binds {\n}\n",
  after: 'binds {\n    Ctrl+Shift+2 { spawn "gdbus"; }\n}\n',
  shortcut: "Ctrl+Shift+2",
  operation: "install",
};
const complete = vi.fn<() => Promise<void>>();

function setup() {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  bridge.setSnapShotShortcutSuppressed.mockReset().mockResolvedValue(undefined);
  bridge.previewSnapShotConfig.mockReset().mockResolvedValue(preview);
  bridge.applySnapShotConfig
    .mockReset()
    .mockResolvedValue({ backupPath: "/config/backup", warning: null });
  complete.mockReset().mockResolvedValue(undefined);
  toast.mockClear();
  return { [Symbol.dispose]: () => platform.mockRestore() };
}

async function renderConfig(
  desktop: "niri" | "hyprland" = "niri",
  keybindings?: ResolvedKeybindingsConfig,
) {
  const state: DesktopSnapShotState = {
    mode: "portal",
    linuxBackend: desktop,
    shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
    shortcutRegistered: false,
    shortcutActionRegistered: true,
    shortcutMessage: null,
    message: null,
    shortcutConfigPath: preview.path,
    shortcutBinding: "manual binding",
  };
  const registry = AtomRegistry.make({
    initialValues: keybindings
      ? [Atom.initialValue(primaryServerKeybindingsAtom, keybindings)]
      : [],
  });
  const ui = keybindings ? (
    <RegistryContext value={registry}>
      <CaptureShortcutConfig state={state} onComplete={complete} />
    </RegistryContext>
  ) : (
    <CaptureShortcutConfig state={state} onComplete={complete} />
  );
  const screen = await render(ui);
  const disposeScreen = screen[Symbol.asyncDispose].bind(screen);
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  const recorder = () => container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  return Object.assign(screen, {
    button,
    recorder,
    diff: () => container.querySelector('[aria-label="Shortcut changes"]'),
    alert: () => container.querySelector('[role="alert"]'),
    advanced: () => container.querySelector("details")!,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).toBeDefined();
      await act(async () => target!.click());
    },
    async recordKeys(keys: string) {
      await userEvent.click(recorder());
      await userEvent.keyboard(keys);
    },
    async [Symbol.asyncDispose]() {
      try {
        await disposeScreen();
      } finally {
        registry.dispose();
      }
    },
  });
}

it.each(["niri"] as const)(
  "shows the fallback before review and requires separate read and write approval on %s",
  async (desktop) => {
    using _env = setup();
    await using screen = await renderConfig(desktop);
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );
    await expect.element(screen.recorder()).not.toHaveAttribute("data-keybinding-capture");
    await userEvent.click(screen.recorder());
    await expect.element(screen.recorder()).toHaveAttribute("data-keybinding-capture", "");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.recorder()).not.toHaveAttribute("data-keybinding-capture");
    expect(screen.advanced().textContent).toContain("manual binding");
    expect(bridge.previewSnapShotConfig).not.toHaveBeenCalled();
    await screen.click("Review changes");
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );
    expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
    expect(screen.diff()).not.toBeNull();
    await screen.click("Save shortcut");
    expect(bridge.applySnapShotConfig).toHaveBeenCalledExactlyOnceWith(preview.id);
    expect(complete).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  },
);

it("keeps recording through repeated keys and chords the desktop cannot save", async () => {
  using _env = setup();
  await using screen = await renderConfig("niri");

  await userEvent.click(screen.recorder());
  await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Enter>2/}");
  await userEvent.keyboard("{Control>}{Shift>}{Escape}{/Shift}{/Control}");
  await expect
    .element(screen.getByText("Choose a letter, number, or function key with Ctrl, Alt, or Super."))
    .toBeVisible();
  await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "true");

  await userEvent.keyboard("{Control>}{Alt>}y{/Alt}{/Control}");
  await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "false");
  await screen.click("Review changes");
  expect(bridge.previewSnapShotConfig).toHaveBeenCalledWith(
    expect.objectContaining({ shortcut: "ctrl+alt+y" }),
  );
});

it("allows recording and installing Ctrl+Shift+2 with default T3 keybindings", async () => {
  using _env = setup();
  await using screen = await renderConfig("niri", DEFAULT_RESOLVED_KEYBINDINGS);
  await screen.recordKeys("{Control>}{Shift>}2{/Shift}{/Control}");
  expect(screen.alert()).toBeNull();
  expect(screen.button("Review changes")?.disabled).toBe(false);
  expect(screen.button("Choose a different file…")?.disabled).toBe(false);
  await screen.click("Review changes");
  expect(bridge.previewSnapShotConfig).toHaveBeenCalledExactlyOnceWith({
    operation: "install",
    chooseFile: false,
    shortcut: "ctrl+shift+2",
  });
  expect(screen.button("Save shortcut")?.disabled).toBe(false);
  await screen.click("Save shortcut");
  expect(bridge.applySnapShotConfig).toHaveBeenCalledExactlyOnceWith(preview.id);
});

it("blocks recording and previewing Shift+F1 when a custom usagePageOpen binding uses it", async () => {
  using _env = setup();
  const customBindings = mergeWithDefaultKeybindings([
    {
      command: "usage.period.week",
      shortcut: parseKeybindingShortcut("Shift+F1")!,
      whenAst: { type: "identifier", name: "usagePageOpen" },
    },
  ]);

  {
    await using recorded = await renderConfig("niri", customBindings);
    await recorded.recordKeys("{Shift>}{F1}{/Shift}");
    expect(recorded.alert()?.textContent).toBe(
      'T3 Code already uses this for "Usage: Period: 7 days".',
    );
    expect(recorded.button("Review changes")?.disabled).toBe(true);
    expect(recorded.button("Choose a different file…")?.disabled).toBe(true);
    expect(recorded.button("Remove shortcut…")?.disabled).toBe(false);
    expect(bridge.previewSnapShotConfig).not.toHaveBeenCalled();
    expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
  }

  bridge.previewSnapShotConfig.mockResolvedValue({
    ...preview,
    before: 'binds {\n    Shift+F1 { spawn "gdbus"; }\n    Shift+F9 { spawn "gdbus"; }\n}\n',
    after: 'binds {\n    Shift+F1 { spawn "gdbus"; }\n}\n',
    shortcut: "Shift+F1",
  });
  {
    await using previewed = await renderConfig("hyprland", customBindings);
    await previewed.click("Review changes");
    expect(previewed.alert()?.textContent).toBe(
      'T3 Code already uses this for "Usage: Period: 7 days".',
    );
    expect(previewed.button("Save shortcut")?.disabled).toBe(true);
    expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
  }
});

it("blocks Ctrl+Shift+2 when usage.period.week is rebound globally without usagePageOpen", async () => {
  using _env = setup();
  const globalUsageWeek = mergeWithDefaultKeybindings([
    {
      command: "usage.period.week",
      shortcut: parseKeybindingShortcut("Ctrl+Shift+2")!,
    },
  ]);
  await using screen = await renderConfig("niri", globalUsageWeek);
  await screen.recordKeys("{Control>}{Shift>}2{/Shift}{/Control}");
  expect(screen.alert()?.textContent).toBe(
    'T3 Code already uses this for "Usage: Period: 7 days".',
  );
  expect(screen.button("Review changes")?.disabled).toBe(true);
  expect(bridge.previewSnapShotConfig).not.toHaveBeenCalled();
  expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
});

it("blocks installing Shift+F6 while T3 uses it", async () => {
  using _env = setup();
  await using screen = await renderConfig("niri", DEFAULT_RESOLVED_KEYBINDINGS);
  await screen.recordKeys("{Shift>}{F6}{/Shift}");
  expect(screen.alert()?.textContent).toBe(
    'T3 Code already uses this for "Focus Previous Workspace Area".',
  );
  expect(screen.button("Review changes")?.disabled).toBe(true);
  expect(screen.button("Choose a different file…")?.disabled).toBe(true);
  expect(screen.button("Remove shortcut…")?.disabled).toBe(false);
  expect(bridge.previewSnapShotConfig).not.toHaveBeenCalled();
  expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
});

it("blocks applying an existing conflicting Shift+F6 preview without recording", async () => {
  using _env = setup();
  bridge.previewSnapShotConfig.mockResolvedValue({
    ...preview,
    before: 'binds {\n    Shift+F6 { spawn "gdbus"; }\n    Shift+F9 { spawn "gdbus"; }\n}\n',
    after: 'binds {\n    Shift+F6 { spawn "gdbus"; }\n}\n',
    shortcut: "Shift+F6",
  });
  await using screen = await renderConfig("niri", DEFAULT_RESOLVED_KEYBINDINGS);
  await screen.click("Review changes");
  expect(screen.alert()?.textContent).toBe(
    'T3 Code already uses this for "Focus Previous Workspace Area".',
  );
  expect(screen.button("Save shortcut")?.disabled).toBe(true);
  expect(screen.button("Choose a different file…")?.disabled).toBe(false);
  expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
  await screen.click("Cancel");
  expect(screen.alert()).toBeNull();
});

it("clears a rejected draft after removing an existing shortcut", async () => {
  using _env = setup();
  bridge.previewSnapShotConfig.mockResolvedValue({
    ...preview,
    before: 'binds {\n    Ctrl+Shift+2 { spawn "gdbus"; }\n}\n',
    after: "binds {\n}\n",
    operation: "remove",
  });
  await using screen = await renderConfig("niri", DEFAULT_RESOLVED_KEYBINDINGS);
  await screen.recordKeys("{Shift>}{F6}{/Shift}");
  expect(screen.button("Review changes")?.disabled).toBe(true);
  await screen.click("Remove shortcut…");
  expect(screen.alert()).toBeNull();
  await screen.click("Remove shortcut");
  expect(screen.alert()).toBeNull();
  expect(screen.container.textContent).toContain("Shortcut removed.");
  expect(screen.button("Review changes")?.disabled).toBe(false);
  expect(screen.button("Choose a different file…")?.disabled).toBe(false);
});

it("keeps the removal error visible when a stale remove preview fails with a conflicting draft", async () => {
  using _env = setup();
  bridge.previewSnapShotConfig.mockResolvedValue({
    ...preview,
    before: 'binds {\n    Ctrl+Shift+2 { spawn "gdbus"; }\n}\n',
    after: "binds {\n}\n",
    operation: "remove",
  });
  bridge.applySnapShotConfig.mockRejectedValue(
    new Error("Your config changed since this preview. Nothing was saved."),
  );
  await using screen = await renderConfig("niri", DEFAULT_RESOLVED_KEYBINDINGS);
  await screen.recordKeys("{Shift>}{F6}{/Shift}");
  await screen.click("Remove shortcut…");
  await screen.click("Remove shortcut");
  expect(screen.alert()?.textContent).toBe(
    "Couldn't save your shortcut. Review the changes and try again.",
  );
  expect(screen.advanced().textContent).toContain("Your config changed since this preview.");
});

it("allows previewing and saving Shift+F6 once remapped in T3", async () => {
  using _env = setup();
  bridge.previewSnapShotConfig.mockResolvedValue({
    ...preview,
    after: 'binds {\n    Shift+F6 { spawn "gdbus"; }\n}\n',
    shortcut: "Shift+F6",
  });
  const remappedBindings = mergeWithDefaultKeybindings([
    {
      command: "workspace.focusPrevious",
      shortcut: parseKeybindingShortcut("Ctrl+Alt+F6")!,
    },
  ]);

  await using screen = await renderConfig("niri", remappedBindings);
  await screen.recordKeys("{Shift>}{F6}{/Shift}");
  expect(screen.alert()).toBeNull();
  expect(screen.button("Review changes")?.disabled).toBe(false);
  await screen.click("Review changes");
  expect(bridge.previewSnapShotConfig).toHaveBeenCalledExactlyOnceWith({
    operation: "install",
    chooseFile: false,
    shortcut: "shift+f6",
  });
  expect(screen.button("Save shortcut")?.disabled).toBe(false);
  await screen.click("Save shortcut");
  expect(bridge.applySnapShotConfig).toHaveBeenCalledExactlyOnceWith(preview.id);
});
