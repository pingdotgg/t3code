/// <reference lib="dom" />
import { expect } from "e2e";
import * as FileSystem from "effect/FileSystem";

import { runPromise, test, WEB } from "./dume.ts";

test(
  "An older autosave error clears when the editor saves the current draft",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", { "notes.txt": "Original notes" });
    const thread = await dume.thread({ project, title: "Edit notes", messages: ["Start"] });

    const path = `${project}/notes.txt`;
    const chmod = (mode: number) =>
      runPromise(FileSystem.FileSystem.use((fs) => fs.chmod(path, mode)));
    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        const request = typeof data === "string" ? JSON.parse(data) : null;
        if (
          request?._tag !== "Request" ||
          request.tag !== "projects.writeFile" ||
          request.payload?.relativePath !== "notes.txt"
        ) {
          return send.call(this, data);
        }
        const { contents } = request.payload;
        // Hold both writes until the file has the intended permissions for that write.
        document.addEventListener(contents, () => send.call(this, data), { once: true });
        document.documentElement.dataset.heldNotesSave = contents;
        const onReply = (event: MessageEvent) => {
          if (typeof event.data !== "string") return;
          for (const reply of [JSON.parse(event.data)].flat()) {
            if (reply._tag !== "Exit" || String(reply.requestId) !== String(request.id)) continue;
            document.documentElement.dataset.notesSaveResult = reply.exit._tag;
            this.removeEventListener("message", onReply);
          }
        };
        this.addEventListener("message", onReply);
      };
    });

    await dume.open(thread);
    await screen
      .getByRole("button", "Fork from this response", { exact: true })
      .waitFor({ state: "attached" });
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("notes.txt");
    await screen.getByRole("option", "notes.txt", { exact: false }).tap();
    const editor = screen.getByRole("textbox", "notes.txt", { exact: true });
    await editor.waitFor({ state: "visible", timeout: 30_000 });
    await editor.tap();
    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.type("First draft");
    await browser
      .locator('html[data-held-notes-save="First draft"]')
      .waitFor({ state: "attached" });
    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.type("Final draft");
    const releaseSave = (contents: string) =>
      browser.evaluate((name) => {
        document.dispatchEvent(new Event(name));
        return null;
      }, contents);

    await chmod(0o444);
    try {
      await releaseSave("First draft");
      await browser
        .locator('html[data-notes-save-result="Failure"]')
        .waitFor({ state: "attached" });
    } finally {
      await chmod(0o644);
    }
    // Hovering pauses the toast's own dismissal, so only the successful save can close it.
    const saveError = screen.getByText("Could not save file", { exact: true });
    await expect(saveError).toBeVisible();
    await saveError.hover();
    await browser
      .locator('html[data-held-notes-save="Final draft"]')
      .waitFor({ state: "attached" });
    await releaseSave("Final draft");
    await browser.locator('html[data-notes-save-result="Success"]').waitFor({ state: "attached" });

    await app.screenshot("editor-after-newest-draft-saved");
    await expect(screen.getByText("Could not save file", { exact: true })).not.toBeVisible({
      timeout: 2_000,
    });
  },
);
