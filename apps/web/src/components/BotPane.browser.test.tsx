import { botThreadId, EnvironmentId } from "@t3tools/contracts";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { useBotPaneStore } from "../botPane";
import { BotPaneView } from "./BotPane";
import { BotBand } from "./sidebar/SidebarBotBand";
import { CommandDialog } from "./ui/command";
import { Popover, PopoverPopup, PopoverTrigger } from "./ui/popover";
import { SidebarProvider } from "./ui/sidebar";

const environmentId = EnvironmentId.make("environment-laptop");
const target = { environmentId, threadId: botThreadId(environmentId) };

function SidebarEscapeFixture({ onSidebarPress }: { readonly onSidebarPress: () => void }) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  return (
    <div className="w-64">
      <BotBand target={target} />
      <button type="button" onClick={onSidebarPress}>
        Sidebar control
      </button>
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger render={<button type="button" />}>Sidebar popover</PopoverTrigger>
        <PopoverPopup initialFocus={false}>Popover content</PopoverPopup>
      </Popover>
      <button type="button" onClick={() => setPopoverOpen(true)}>
        Open detached popover
      </button>
      {renaming ? (
        <input
          aria-label="Sidebar rename"
          autoFocus
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setRenaming(false);
          }}
        />
      ) : (
        <button type="button" onClick={() => setRenaming(true)}>
          Start rename
        </button>
      )}
    </div>
  );
}

describe("BotPaneView", () => {
  it("closes on Esc from any focus, the bot button or the backdrop, leaving open layers and the page behind intact", async () => {
    await page.viewport(1280, 800);
    useBotPaneStore.setState({ open: false, creation: null });
    const sidebarPress = vi.fn();
    const pagePress = vi.fn();
    await using screen = await render(
      <SidebarProvider>
        <SidebarEscapeFixture onSidebarPress={sidebarPress} />
        <main className="relative flex-1">
          <button type="button" className="mt-40" onClick={pagePress}>
            Page behind
          </button>
          <CommandDialog>
            <BotPaneView target={target} />
          </CommandDialog>
        </main>
      </SidebarProvider>,
      { router: "/pull-requests?state=open" },
    );
    const pane = page.getByRole("dialog", { name: "Bot · environment-laptop" });
    const botButton = page.getByRole("button", { name: /^Close bot/ });

    useBotPaneStore.setState({ open: true });
    await expect.element(pane).toBeVisible();
    await expect.element(botButton).toHaveAttribute("aria-expanded", "true");
    // No machine is connected, so creating the missing bot thread fails visibly.
    await expect.element(page.getByText("Could not start the bot")).toBeVisible();

    // Clicking the sidebar keeps the pane open, and pressing Esc from that sidebar focus closes it.
    await page.getByRole("button", { name: "Sidebar control" }).click();
    expect(sidebarPress).toHaveBeenCalledOnce();
    await expect.element(pane).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(pane).not.toBeInTheDocument();

    // A sidebar popover opened after the pane (even with focus outside the popover and its trigger)
    // takes Esc first; the next Esc closes the pane.
    useBotPaneStore.setState({ open: true });
    await expect.element(pane).toBeVisible();
    await page.getByRole("button", { name: "Open detached popover" }).click();
    await expect.element(page.getByText("Popover content")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Popover content")).not.toBeInTheDocument();
    await expect.element(pane).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(pane).not.toBeInTheDocument();

    // A sidebar control that claims Esc (such as an inline rename field) keeps the pane open.
    useBotPaneStore.setState({ open: true });
    await expect.element(pane).toBeVisible();
    await page.getByRole("button", { name: "Start rename" }).click();
    await expect.element(page.getByRole("textbox", { name: "Sidebar rename" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("textbox", { name: "Sidebar rename" }))
      .not.toBeInTheDocument();
    await expect.element(pane).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(pane).not.toBeInTheDocument();

    // Esc from inside the pane closes it too.
    useBotPaneStore.setState({ open: true });
    await expect.element(pane).toBeVisible();
    await page.getByText("Could not start the bot").click();
    await userEvent.keyboard("{Escape}");
    await expect.element(pane).not.toBeInTheDocument();

    useBotPaneStore.setState({ open: true });
    await expect.element(pane).toBeVisible();
    await userEvent.click(screen.getByRole("main"), { position: { x: 100, y: 20 } });
    await expect.element(pane).not.toBeInTheDocument();

    useBotPaneStore.setState({ open: true });
    await expect.element(pane).toBeVisible();
    await botButton.click();
    await expect.element(pane).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: /^Open bot/ }))
      .toHaveAttribute("aria-expanded", "false");

    expect(useBotPaneStore.getState().open).toBe(false);
    expect(screen.router!.state.location.href).toBe("/pull-requests?state=open");
    // The closed pane stays mounted for its next open, and nothing of it covers the page.
    await page.getByRole("button", { name: "Page behind" }).click();
    expect(pagePress).toHaveBeenCalledOnce();
  });

  it("leaves an Esc the composer used to the composer, and closes on any other Esc there", async () => {
    useBotPaneStore.setState({ open: true, creation: null });
    await using _screen = await render(
      <SidebarProvider>
        <div className="relative h-96 flex-1">
          <BotPaneView target={target} />
        </div>
      </SidebarProvider>,
      { router: "/" },
    );
    const pane = page.getByRole("dialog", { name: "Bot · environment-laptop" });
    await expect.element(pane).toBeVisible();
    const schema = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
    // ProseMirror cancels every Esc; the composer also stops the propagation of one it used.
    const focusEditor = (composerUsesEscape: boolean) => {
      const view = new EditorView(pane.element(), {
        state: EditorState.create({ schema }),
        handleKeyDown: (_view, event) => {
          if (!composerUsesEscape || event.key !== "Escape") return false;
          event.stopPropagation();
          return true;
        },
      });
      view.focus();
      return view;
    };

    const usedEscape = focusEditor(true);
    await userEvent.keyboard("{Escape}");
    expect(useBotPaneStore.getState().open).toBe(true);
    usedEscape.destroy();

    focusEditor(false);
    await userEvent.keyboard("{Escape}");
    await expect.element(pane).not.toBeInTheDocument();
  });
});
