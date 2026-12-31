/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

const FILE = `${DUME_HOME}/workflows/notes.ts`;
const DEFINITION =
  '// Original notes\r\nexport default Dume.workflow("notes", { version: 1, payload: Schema.Struct({}) },\n' +
  '  Effect.fn(function* () { return "Done"; }));\r\n';

test(
  "Undoing the only edit leaves a workflow definition with mixed line endings clean",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    let previous: boolean | undefined;
    const setWorkflows = (enabled: boolean) =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
          previous ??= (yield* client["server.getSettings"]({})).workflowsEnabled;
          yield* client["server.updateSettings"]({ patch: { workflowsEnabled: enabled } });
        }).pipe(Effect.scoped),
      );
    await using _fixture = {
      [Symbol.asyncDispose]: () =>
        runPromise(FileSystem.FileSystem.use((fs) => fs.remove(FILE, { force: true }))),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${DUME_HOME}/workflows`, { recursive: true });
        yield* fs.writeFileString(FILE, DEFINITION);
      }),
    );
    try {
      await setWorkflows(true);
      await dume.open("/workflows?definitions=true&file=notes.ts");
      const save = screen.getByRole("button", "Save", { exact: true });
      await save.waitFor();
      const editor = browser.locator('[contenteditable="true"]');
      await editor.waitFor();
      await browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const input = host.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]');
          if (!input) continue;
          input.focus();
          const range = document.createRange();
          range.selectNodeContents(input.querySelector("[data-line]") ?? input);
          range.collapse(true);
          const selection = document.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          break;
        }
        return null;
      });
      await browser.keyboard.type("~");
      await screen.getByText("Unsaved changes", { exact: true }).waitFor();
      if (!(await editor.textContent())?.includes("~")) throw new Error("The edit was not typed.");
      await browser.evaluate(() => {
        for (const host of document.querySelectorAll("*")) {
          const input = host.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]');
          if (input) {
            input.focus();
            break;
          }
        }
        return null;
      });
      await browser.keyboard.press("ControlOrMeta+z");
      await editor.filter({ hasNotText: "~" }).waitFor({ timeout: 5000 });

      await app.screenshot("mixed-line-endings-after-undo");
      await expect(save).toBeDisabled();
    } finally {
      if (previous !== undefined) await setWorkflows(previous);
    }
  },
);
