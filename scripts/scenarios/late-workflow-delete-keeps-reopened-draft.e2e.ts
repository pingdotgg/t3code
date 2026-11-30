/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

declare global {
  interface Window {
    pendingReopenedWorkflowDelete: {
      requested: Promise<void>;
      release: () => Promise<string>;
    };
  }
}

const file = "reopened.ts";
const draft = "// new unsaved workflow edit";

test(
  "Deleting a workflow file preserves the reopened editor draft",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.remove(`${T3_HOME}/workflows/${file}`, { force: true });
            if (previous === undefined) return;
            const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({ patch: { workflowsEnabled: previous } });
          }).pipe(Effect.scoped),
        ),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${T3_HOME}/workflows`, { recursive: true });
        yield* fs.writeFileString(
          `${T3_HOME}/workflows/${file}`,
          'export default T3.workflow("reopened", { version: 1, payload: Schema.Struct({}) }, Effect.fn(function* () {}));',
        );
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Effect.scoped),
    );
    // Hold the real delete until the reopened editor contains an unsaved draft.
    await browser.addInitScript(() => {
      const requested = Promise.withResolvers<void>();
      const replied = Promise.withResolvers<string>();
      let forward = () => {};
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data !== "string" || !data.includes('"workflows.deleteDefinition"')) {
          return send.call(this, data);
        }
        const { id } = JSON.parse(data);
        this.addEventListener("message", (event) => {
          const exit = [JSON.parse(String(event.data))]
            .flat()
            .find((frame) => frame._tag === "Exit" && String(frame.requestId) === String(id));
          if (exit) replied.resolve(String(exit.exit?._tag));
        });
        forward = () => send.call(this, data);
        requested.resolve();
      };
      window.pendingReopenedWorkflowDelete = {
        requested: requested.promise,
        release: () => {
          forward();
          return replied.promise;
        },
      };
    });

    await t3.open(`/workflows?definitions=true&file=${file}`);
    await screen.getByRole("button", "Delete", { exact: true }).tap();
    await screen.getByRole("alertdialog").getByRole("button", "Confirm", { exact: true }).tap();
    await browser.evaluate(() => window.pendingReopenedWorkflowDelete.requested.then(() => null));
    await screen.getByRole("button", "Definitions", { exact: true }).tap();
    await screen.getByRole("button", /^reopened\.ts/).tap();
    const currentFile = screen.getByRole("heading", file, { exact: true });
    await currentFile.waitFor();
    const readEditor = () =>
      browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const editor = host.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]');
          if (editor) {
            const rect = editor.getBoundingClientRect();
            return { text: editor.innerText, x: rect.left + 12, y: rect.top + 10 };
          }
        }
        return null;
      });
    await expect.poll(async () => (await readEditor())?.text).toContain("T3.workflow");
    const editor = await readEditor();
    if (!editor) throw new Error("The reopened editor is missing");
    await browser.mouse.move(editor.x, editor.y);
    await browser.mouse.down();
    await browser.mouse.up();
    await browser.keyboard.press("End");
    await browser.evaluate(async (text) => {
      await navigator.clipboard.writeText(text);
      return null;
    }, draft);
    await browser.keyboard.press("ControlOrMeta+v");
    await expect.poll(async () => (await readEditor())?.text).toContain(draft);
    await expect(screen.getByText("Unsaved changes", { exact: true })).toBeVisible();
    const result = await browser.evaluate(async () => {
      const exit = await window.pendingReopenedWorkflowDelete.release();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return exit;
    });
    if (result !== "Success") throw new Error(`The delete returned ${result}`);
    const fileExists = FileSystem.FileSystem.use((fs) => fs.exists(`${T3_HOME}/workflows/${file}`));
    if (await runPromise(fileExists)) throw new Error(`${file} was not deleted`);
    await app.screenshot("reopened-draft-after-delete");
    await expect(currentFile).toBeVisible();
    await expect.poll(async () => (await readEditor())?.text).toContain(draft);
  },
);
