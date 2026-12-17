/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

const readText = (path: string) =>
  runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)));

test(
  "Files reads, searches and saves in a worktree whose folder name ends in a space",
  WEB,
  async ({ t3, app, browser, screen }) => {
    // Records each file RPC's tag and outcome, with search results, in order.
    await browser.addInitScript(() => {
      const log: Array<string> = [];
      const tags = new Map<string, string>();
      const watched = new WeakSet<WebSocket>();
      Object.assign(window, { fileRpcLog: log });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string") {
          for (const message of [JSON.parse(data)].flat()) {
            if (message?._tag === "Request") tags.set(String(message.id), message.tag);
          }
        }
        if (!watched.has(this)) {
          watched.add(this);
          this.addEventListener("message", (event) => {
            if (typeof event.data !== "string") return;
            for (const message of [JSON.parse(event.data)].flat()) {
              const tag = message?._tag === "Exit" ? tags.get(String(message.requestId)) : null;
              if (!tag?.startsWith("projects.")) continue;
              const paths = message.exit.value?.entries?.map(
                (entry: { path: string }) => entry.path,
              );
              log.push(`${tag}:${message.exit._tag}${paths ? `:${paths.join(",")}` : ""}`);
            }
          });
        }
        return send.call(this, data);
      };
    });
    const rpcLog = () =>
      browser.evaluate(() => (window as unknown as { fileRpcLog: Array<string> }).fileRpcLog);
    // The file tree and editor render in shadow roots that locators do not reach.
    const openTreeRow = (path: string) =>
      browser.evaluate((path) => {
        for (const host of document.querySelectorAll("*")) {
          const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
          if (row) {
            row.click();
            return true;
          }
        }
        return false;
      }, path);
    const editorText = () =>
      browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const content = host.shadowRoot?.querySelector("[data-content]");
          if (content) return content.textContent ?? "";
        }
        return null;
      });
    const focusEditor = () =>
      browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const content = host.shadowRoot?.querySelector<HTMLElement>("[data-content]");
          if (content) {
            content.focus();
            return true;
          }
        }
        return false;
      });

    const project = await t3.project("shop");
    // No `docs` folder exists, so a trimmed path cannot reach the note.
    const worktree = `${project}/docs `;
    const note = "note-in-spaced-folder.txt";
    const git = (cwd: string, ...args: string[]) => runPromise(run("git", args, { cwd }));
    await git(project, "worktree", "add", "-b", "docs-branch", worktree);
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(`${worktree}/${note}`, "note"),
      ),
    );
    await git(worktree, "add", note);
    await git(worktree, "commit", "-m", "note");
    await browser.setViewport({ width: 1600, height: 900 });

    await t3.open("/");
    await browser
      .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
      .first()
      .click();
    await screen.getByRole("option", /^docs-branch\b/).tap();
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Files").tap();
    await expect.poll(() => openTreeRow(note)).toBe(true);
    await expect.poll(editorText).toBe("note");
    await app.screenshot("note-opened");

    await browser.locator('input[placeholder="Search files"]').first().fill("note");
    await expect.poll(rpcLog).toContain(`projects.searchEntries:Success:${note}`);

    await expect.poll(focusEditor).toBe(true);
    await browser.keyboard.press("ControlOrMeta+End");
    await browser.keyboard.type(" saved");
    await expect.poll(() => readText(`${worktree}/${note}`)).toBe("note saved");
  },
);
