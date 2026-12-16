import { botThreadId, EnvironmentId } from "@t3tools/contracts";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { useBotShadeStore } from "../botShade";
import { BotShadeSheet } from "./BotShade";

describe("BotShadeSheet", () => {
  it("closes on Esc and on its handle, leaving the page behind where it was", async () => {
    useBotShadeStore.setState({ open: false, creation: null });
    const environmentId = EnvironmentId.make("environment-laptop");
    await using screen = await render(
      <BotShadeSheet target={{ environmentId, threadId: botThreadId(environmentId) }} />,
      { router: "/pull-requests?state=open" },
    );
    const shade = page.getByRole("dialog", { name: "Bot · environment-laptop" });

    useBotShadeStore.setState({ open: true });
    await expect.element(shade).toBeVisible();
    // No machine is connected, so creating the missing bot thread fails visibly.
    await expect.element(page.getByText("Could not start the bot")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(shade).not.toBeInTheDocument();

    useBotShadeStore.setState({ open: true });
    await page.getByRole("button", { name: "Close bot" }).click();
    await expect.element(shade).not.toBeInTheDocument();

    expect(useBotShadeStore.getState().open).toBe(false);
    expect(screen.router!.state.location.href).toBe("/pull-requests?state=open");
  });

  it("leaves an Esc the composer used to the composer, and closes on any other Esc there", async () => {
    useBotShadeStore.setState({ open: true, creation: null });
    const environmentId = EnvironmentId.make("environment-laptop");
    await using _screen = await render(
      <BotShadeSheet target={{ environmentId, threadId: botThreadId(environmentId) }} />,
      { router: "/" },
    );
    const shade = page.getByRole("dialog", { name: "Bot · environment-laptop" });
    await expect.element(shade).toBeVisible();
    const schema = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
    // ProseMirror cancels every Esc; the composer also stops the propagation of one it used.
    const focusEditor = (composerUsesEscape: boolean) => {
      const view = new EditorView(shade.element(), {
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
    expect(useBotShadeStore.getState().open).toBe(true);
    usedEscape.destroy();

    focusEditor(false);
    await userEvent.keyboard("{Escape}");
    await expect.element(shade).not.toBeInTheDocument();
  });
});
