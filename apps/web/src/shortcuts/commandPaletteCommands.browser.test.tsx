import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import {
  dispatchCommandPalette,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { useThemeEditorStore } from "../components/settings/themeEditorStore";
import { startMainAppLocationTracking } from "../components/sidebar/mainAppLocation";
import { installCommandPaletteCommands } from "./commandPaletteCommands";

const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+k", command: "commandPalette.toggle" },
  { key: "mod+alt+shift+t", command: "themeEditor.toggle" },
  { key: "mod+u", command: "usage.open" },
  { key: "mod+shift+w", command: "workflows.open" },
]);

function MountedPalette() {
  useCommandPaletteMount();
  return null;
}

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useThemeEditorStore.setState(useThemeEditorStore.getInitialState(), true);
}

describe("command palette shortcuts", () => {
  it("open the palette while it is mounted, keep it open on repeat, and it closes when it unmounts", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}k{/Control}");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    const repeatEvent = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(useCommandPaletteStore.getState().open).toBe(true);

    await screen.rerender(<div />);
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });

  it("toggles workflows with a configured shortcut, closes the palette, and ignores held repeats", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/env-1/thread-1" });
    using stack = new DisposableStack();
    stack.defer(startMainAppLocationTracking(screen.router!));
    stack.defer(installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }));
    dispatchCommandPalette({ _tag: "SetOpen", open: true });

    const repeatEvent = new KeyboardEvent("keydown", {
      key: "W",
      ctrlKey: true,
      shiftKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(screen.router!.state.location.pathname).toBe("/env-1/thread-1");

    await userEvent.keyboard("{Control>}{Shift>}w{/Shift}{/Control}");
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/workflows");
    });
    expect(useCommandPaletteStore.getState().open).toBe(false);

    await userEvent.keyboard("{Control>}{Shift>}w{/Shift}{/Control}");
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/env-1/thread-1");
    });
  });

  it("leaves a direct /workflows/ visit via the toggle shortcut", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/workflows/" });
    using stack = new DisposableStack();
    stack.defer(startMainAppLocationTracking(screen.router!));
    stack.defer(installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }));

    await userEvent.keyboard("{Control>}{Shift>}w{/Shift}{/Control}");
    await vi.waitFor(() => {
      expect(screen.router!.state.location.pathname).toBe("/");
    });
  });
});
