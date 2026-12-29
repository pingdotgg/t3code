import type { DesktopCaptureConfigPreview, DesktopSnapShotState } from "@t3tools/contracts/ipc";
import { DEFAULT_CLIENT_SETTINGS, type SnapShotShortcut } from "@t3tools/contracts/settings";
import { useState } from "react";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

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
import { useSnapShotShortcutRecorder } from "./useSnapShotShortcutRecorder";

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

async function renderConfig(desktop: "niri" | "hyprland" = "niri") {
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
  const screen = await render(<CaptureShortcutConfig state={state} onComplete={complete} />);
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

it("consumes repeated keys and rejects unsupported Niri/Hyprland chords with a hint", async () => {
  using _env = setup();
  await using screen = await renderConfig("niri");

  await userEvent.click(screen.recorder());
  await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "true");
  const windowKeyDown = vi.fn();
  window.addEventListener("keydown", windowKeyDown);
  try {
    await userEvent.keyboard("{Enter>2/}");
    await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{ >2/}");
    await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "true");
    expect(windowKeyDown).not.toHaveBeenCalled();

    await userEvent.keyboard("{Control>}{Shift>}{Escape}{/Shift}{/Control}");
    await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "true");
    expect(screen.container.querySelector('[role="status"]')?.textContent).toBe(
      "Choose a letter, number, or function key with Ctrl, Alt, or Super.",
    );
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );

    await userEvent.keyboard("{Control>}{Alt>}y{/Alt}{/Control}");
    await expect.element(screen.recorder()).toHaveAttribute("aria-pressed", "false");
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Alt+Y",
    );
    await screen.click("Review changes");
    expect(bridge.previewSnapShotConfig).toHaveBeenCalledWith(
      expect.objectContaining({ shortcut: "ctrl+alt+y" }),
    );
  } finally {
    window.removeEventListener("keydown", windowKeyDown);
  }
});

function DefaultRecorderHarness({ onRecord }: { onRecord: (shortcut: SnapShotShortcut) => void }) {
  const [shortcut, setShortcut] = useState<SnapShotShortcut>(
    DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
  );
  const recorder = useSnapShotShortcutRecorder({
    shortcut,
    onRecord: (next) => {
      setShortcut(next);
      onRecord(next);
    },
    onError: () => undefined,
  });
  return recorder.input;
}

it("records modified Escape shortcuts when the surface supports them", async () => {
  using _env = setup();
  const onRecord = vi.fn<(shortcut: SnapShotShortcut) => void>();
  await using screen = await render(<DefaultRecorderHarness onRecord={onRecord} />);
  const recorder = screen.container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;

  await userEvent.click(recorder);
  await expect.element(recorder).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Control>}{Shift>}{Escape}{/Shift}{/Control}");
  await expect.element(recorder).toHaveAttribute("aria-pressed", "false");
  expect(onRecord).toHaveBeenCalledWith({
    key: "escape",
    modKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: true,
    metaKey: false,
  });
  expect(recorder.getAttribute("aria-label")).toBe(
    "Record snapshot shortcut, currently Ctrl+Shift+Esc",
  );
});
