/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

declare global {
  interface Window {
    pendingWorkflowDelete: {
      requested: Promise<void>;
      release: () => Promise<string>;
    };
  }
}

const definition = (
  name: string,
) => `export default Dume.workflow("${name}", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () { return "${name}"; }));
`;

test(
  "Deleting one workflow file leaves the next file open",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo");
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            for (const name of ["archive", "release"]) {
              yield* fs.remove(`${DUME_HOME}/workflows/${name}.ts`, { force: true });
            }
            if (previous === undefined) return;
            const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
            yield* client["server.updateSettings"]({ patch: { workflowsEnabled: previous } });
          }).pipe(Effect.scoped),
        ),
    };
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${DUME_HOME}/workflows`, { recursive: true });
        for (const name of ["archive", "release"]) {
          yield* fs.writeFileString(`${DUME_HOME}/workflows/${name}.ts`, definition(name));
        }
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        previous = (yield* client["server.getSettings"]({})).workflowsEnabled;
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: true } });
      }).pipe(Effect.scoped),
    );
    // Delay sending the real delete until the next file is open, as with a slow connection.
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
      window.pendingWorkflowDelete = {
        requested: requested.promise,
        release: () => {
          forward();
          return replied.promise;
        },
      };
    });

    await dume.open("/workflows?definitions=true&file=archive.ts");
    await screen.getByRole("button", "Delete", { exact: true }).tap();
    await screen.getByRole("alertdialog").getByRole("button", "Confirm", { exact: true }).tap();
    await browser.evaluate(() => window.pendingWorkflowDelete.requested.then(() => null));
    await screen.getByRole("button", "Definitions", { exact: true }).tap();
    await screen.getByRole("button", /^release\.ts/).tap();
    const currentFile = screen.getByRole("heading", "release.ts", { exact: true });
    await currentFile.waitFor();
    const result = await browser.evaluate(() => window.pendingWorkflowDelete.release());
    if (result !== "Success") throw new Error(`The delete returned ${result}`);
    const archiveExists = FileSystem.FileSystem.use((fs) =>
      fs.exists(`${DUME_HOME}/workflows/archive.ts`),
    );
    if (await runPromise(archiveExists)) throw new Error("archive.ts was not deleted");
    // A change on disk after the delete reached the client: once the open editor shows it, the
    // client has handled the delete's reply too.
    const marker = "// changed after the delete";
    await runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(
          `${DUME_HOME}/workflows/release.ts`,
          `${definition("release")}${marker}\n`,
        ),
      ),
    );
    await expect
      .poll(() =>
        browser.evaluate(() => {
          for (const host of document.querySelectorAll("*")) {
            const editor = host.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]');
            if (editor) return editor.innerText;
          }
          return null;
        }),
      )
      .toContain(marker);
    await app.screenshot("second-file-after-delete");
    await expect(currentFile).toBeVisible();
  },
);
