import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../index.css";

import { act, render } from "../../test/render";
import { trackNavigationHistory } from "../navigationHistory";

const state = vi.hoisted(() => ({ navigate: vi.fn() }));

// One key toggles Usage: it opens Usage elsewhere and goes back from it.
const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+u", command: "navigation.back", when: "usagePageOpen" },
  { key: "mod+u", command: "usage.open", when: "!usagePageOpen" },
  { key: "ctrl+a", command: "navigation.back", when: "!terminalFocus" },
  { key: "ctrl+d", command: "navigation.forward", when: "!terminalFocus" },
]);

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => keybindings) as never,
}));
vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig: compile } = await import("@t3tools/shared/keybindings");
  // Factories are hoisted above the module's own constants.
  const compiled = compile([
    { key: "mod+u", command: "navigation.back", when: "usagePageOpen" },
    { key: "mod+u", command: "usage.open", when: "!usagePageOpen" },
    { key: "ctrl+a", command: "navigation.back", when: "!terminalFocus" },
    { key: "ctrl+d", command: "navigation.forward", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(compiled) };
});
// Like main's AppRouteModal test: the dictation indicator reads environments not set up here.
vi.mock("./chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));

import { useCommandPaletteMount } from "../commandPaletteStore";
import { installCommandPaletteCommands } from "../shortcuts/commandPaletteCommands";
import { registerNavigationHistoryCommands } from "./AppSidebarLayout";
import { AppRouteModal } from "./AppRouteModal";

function MountedPalette() {
  useCommandPaletteMount();
  return null;
}

// regression: #21357
describe("usage toggle shortcut on Usage", () => {
  it("goes back", async () => {
    vi.clearAllMocks();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(null);
    const router = screen.router;
    if (!router) throw new Error("This test requires a router");
    using _history = { [Symbol.dispose]: trackNavigationHistory(router.history) };
    using _commands = { [Symbol.dispose]: registerNavigationHistoryCommands(router) };
    await router.navigate({ to: "/usage" });

    using back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    await userEvent.keyboard("{Control>}u{/Control}");

    expect(back).toHaveBeenCalledOnce();
  });

  it("handles custom history shortcuts before a focused editor consumes them", async () => {
    vi.clearAllMocks();
    await using screen = await render(
      <textarea
        aria-label="Editor"
        onKeyDown={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      />,
    );
    const router = screen.router;
    if (!router) throw new Error("This test requires a router");
    using _history = { [Symbol.dispose]: trackNavigationHistory(router.history) };
    using _commands = { [Symbol.dispose]: registerNavigationHistoryCommands(router) };
    await router.navigate({ to: "/usage" });
    await router.navigate({ to: "/settings" });
    await act(() => router.history.back());
    using back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    using forward = vi.spyOn(window.history, "forward").mockImplementation(() => undefined);
    await userEvent.click(screen.getByRole("textbox", { name: "Editor" }));
    await userEvent.keyboard("{Control>}a{/Control}{Control>}d{/Control}");
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  // Both listeners sit on window, so the palette must not claim the key whatever their order.
  it("does not reopen Usage from the command palette", async () => {
    vi.clearAllMocks();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/usage" });
    using navigate = vi.spyOn(screen.router!, "navigate");
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}u{/Control}");

    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("usage route modal", () => {
  it.each(["escape", "backdrop"])("returns to the opener with %s", async (action) => {
    state.navigate.mockClear();
    await using _screen = await render(<AppRouteModal label="Usage">Usage</AppRouteModal>);
    const dialog = page.getByRole("dialog", { name: "Usage" });
    await expect.element(dialog).toBeVisible();

    if (action === "escape") await userEvent.keyboard("{Escape}");
    else {
      const viewport = document.querySelector('[data-slot="dialog-viewport"]');
      if (!viewport) throw new Error("Missing modal backdrop");
      await act(() => {
        viewport.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        viewport.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    }

    await expect.poll(() => state.navigate.mock.calls).toEqual([[{ href: "/", replace: true }]]);
    await expect.element(dialog).not.toBeInTheDocument();
  });
});
