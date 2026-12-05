import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { LayoutPaneContext, type LayoutPaneState } from "./layoutPaneContext";
import { usePaneCommands } from "./paneCommands";

const keybindings: ResolvedKeybindingsConfig = [
  {
    command: "terminal.toggle" satisfies KeybindingCommand,
    shortcut: {
      key: "k",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: false,
    },
  },
];

function pane(paneId: string, focus: "focused" | "related" | "none"): LayoutPaneState {
  return {
    tabId: paneId,
    paneId,
    split: true,
    narrow: false,
    leadingEdge: false,
    trailingEdge: false,
    focused: focus === "focused",
    related: focus === "related",
    visible: true,
  };
}

function Commands({ onToggle, thread }: { onToggle: () => void; thread?: boolean }) {
  usePaneCommands(
    { "terminal.toggle": () => onToggle() },
    { keybindings, thread: thread === true },
  );
  return null;
}

function press(): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true }));
}

function Panes({
  focused,
  related = false,
  handlers,
}: {
  focused: "a" | "b" | null;
  related?: boolean;
  handlers: { a: () => void; b: () => void; related: () => void };
}) {
  return (
    <>
      <LayoutPaneContext value={pane("a", focused === "a" ? "focused" : "none")}>
        <Commands onToggle={handlers.a} />
      </LayoutPaneContext>
      <LayoutPaneContext value={pane("b", focused === "b" ? "focused" : "none")}>
        <Commands onToggle={handlers.b} />
      </LayoutPaneContext>
      <LayoutPaneContext value={pane("c", related ? "related" : "none")}>
        <Commands onToggle={handlers.related} thread />
      </LayoutPaneContext>
    </>
  );
}

describe("usePaneCommands", () => {
  it("routes a key to the focused pane alone and follows focus to another pane", async () => {
    const handlers = { a: vi.fn(), b: vi.fn(), related: vi.fn() };
    await using screen = await render(<Panes focused="a" handlers={handlers} />);

    press();
    expect(handlers.a).toHaveBeenCalledOnce();
    expect(handlers.b).not.toHaveBeenCalled();
    expect(handlers.related).not.toHaveBeenCalled();

    await screen.rerender(<Panes focused="b" handlers={handlers} />);
    press();
    expect(handlers.a).toHaveBeenCalledOnce();
    expect(handlers.b).toHaveBeenCalledOnce();

    await screen.rerender(<Panes focused={null} related handlers={handlers} />);
    press();
    expect(handlers.a).toHaveBeenCalledOnce();
    expect(handlers.b).toHaveBeenCalledOnce();
    expect(handlers.related).toHaveBeenCalledOnce();
  });
});
