import { botThreadId, EnvironmentId } from "@t3tools/contracts";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { useBotPaneStore } from "../botPane";
import { BotPaneView } from "./BotPane";
import { BotBand } from "./sidebar/SidebarBotBand";
import { CommandDialog } from "./ui/command";
import { SidebarProvider } from "./ui/sidebar";

const environmentId = EnvironmentId.make("environment-laptop");
const target = { environmentId, threadId: botThreadId(environmentId) };

describe("BotPaneView", () => {
  it("closes on Esc, the bot button or the backdrop, leaving the page behind where it was", async () => {
    await page.viewport(1280, 800);
    useBotPaneStore.setState({ open: false, creation: null });
    const sidebarPress = vi.fn();
    await using screen = await render(
      <SidebarProvider>
        <div className="w-64">
          <BotBand target={target} />
          <button type="button" onClick={sidebarPress}>
            Sidebar control
          </button>
        </div>
        <main className="relative flex-1">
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
    await expect.element(botButton).toHaveAttribute("data-active", "true");
    // No machine is connected, so creating the missing bot thread fails visibly.
    await expect.element(page.getByText("Could not start the bot")).toBeVisible();
    // The sidebar beside the pane stays usable, and a press or an Esc there leaves the pane open.
    await page.getByRole("button", { name: "Sidebar control" }).click();
    expect(sidebarPress).toHaveBeenCalledOnce();
    await userEvent.keyboard("{Escape}");
    await expect.element(pane).toBeVisible();

    await page.getByText("Could not start the bot").click();
    await expect.element(pane).toBeVisible();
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
      .toHaveAttribute("data-active", "false");

    expect(useBotPaneStore.getState().open).toBe(false);
    expect(screen.router!.state.location.href).toBe("/pull-requests?state=open");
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
