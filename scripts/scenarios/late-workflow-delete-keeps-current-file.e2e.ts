/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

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
) => `export default T3.workflow("${name}", { version: 1, payload: Schema.Struct({}) },
  Effect.fn(function* () { return "${name}"; }));
`;

test(
  "Deleting one workflow file leaves the next file open",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    let previous: boolean | undefined;
    await using _cleanup = {
      [Symbol.asyncDispose]: () =>
        runPromise(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            for (const name of ["archive", "release"]) {
              yield* fs.remove(`${T3_HOME}/workflows/${name}.ts`, { force: true });
            }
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
        for (const name of ["archive", "release"]) {
          yield* fs.writeFileString(`${T3_HOME}/workflows/${name}.ts`, definition(name));
        }
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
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

    await t3.open("/workflows?definitions=true&file=archive.ts");
    await screen.getByRole("button", "Delete", { exact: true }).tap();
    await screen.getByRole("alertdialog").getByRole("button", "Confirm", { exact: true }).tap();
    await browser.evaluate(() => window.pendingWorkflowDelete.requested.then(() => null));
    await screen.getByRole("button", "Definitions", { exact: true }).tap();
    await screen.getByRole("button", /^release\.ts/).tap();
    const currentFile = screen.getByRole("heading", "release.ts", { exact: true });
    await currentFile.waitFor();
    const result = await browser.evaluate(async () => {
      const exit = await window.pendingWorkflowDelete.release();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return exit;
    });
    if (result !== "Success") throw new Error(`The delete returned ${result}`);
    const archiveExists = FileSystem.FileSystem.use((fs) =>
      fs.exists(`${T3_HOME}/workflows/archive.ts`),
    );
    if (await runPromise(archiveExists)) throw new Error("archive.ts was not deleted");
    await app.screenshot("second-file-after-delete");
    await expect(currentFile).toBeVisible();
  },
);
