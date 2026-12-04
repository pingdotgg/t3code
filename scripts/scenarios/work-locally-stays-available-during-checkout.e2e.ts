import * as NodeNet from "node:net";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Work locally stays available while a new thread is checking out its worktree",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const connected = Promise.withResolvers<void>();
    const sockets = new Set<NodeNet.Socket>();
    const gate = NodeNet.createServer((socket) => {
      sockets.add(socket);
      connected.resolve();
    });
    await new Promise<void>((resolve, reject) => {
      gate.once("error", reject);
      gate.listen(0, "127.0.0.1", resolve);
    });
    using _gate = {
      [Symbol.dispose]() {
        for (const socket of sockets) socket.destroy();
        gate.close();
      },
    };
    const address = gate.address();
    if (!address || typeof address === "string") throw new Error("Missing Git hook port");
    const project = await t3.project("demo", {
      "t3.json": JSON.stringify({ defaultThreadEnvMode: "worktree" }),
      "wait.cjs": `require("node:net").connect(${address.port}, "127.0.0.1").resume();\n`,
    });
    const seed = await t3.thread({
      project,
      title: "Demo work",
      messages: ["Start"],
      model: "showcase",
    });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hook = `${project}/.git/hooks/post-checkout`;
        yield* fs.writeFileString(
          hook,
          `#!/bin/sh\nexec "${process.execPath}" "${project}/wait.cjs"\n`,
        );
        yield* fs.chmod(hook, 0o755);
      }),
    );
    await t3.open(seed);
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    const workspacePicker = browser
      .locator('[data-composer-shortcut~="composer.workspace"]:visible')
      .first();
    await workspacePicker.getByText("New worktree", { exact: true }).waitFor();
    const model = browser.locator("[data-chat-provider-model-picker]");
    await model.tap();
    await screen.getByPlaceholder("Search models...").fill("Showcase");
    await screen.getByRole("option", /^Showcase/).tap();
    const composer = screen.getByRole("textbox");
    await composer.fill("Review the setup script");
    await composer.press("Enter");
    const setup = screen.getByRole("region", "Worktree setup", { exact: true });
    await setup.getByRole("button", "Cancel", { exact: true }).waitFor();
    await connected.promise;
    // The server accepts the launch before checkout, so the route leaves the draft mid-setup.
    await expect
      .poll(async () => new URL(await browser.url()).pathname.startsWith("/draft/"))
      .toBe(false);
    await app.screenshot("first-message-waiting-for-worktree-checkout");
    await expect(setup.getByRole("button", "Work locally", { exact: true })).toBeVisible();
    const threadId = new URL(await browser.url()).pathname.split("/").at(-1) ?? "";
    await setup.getByRole("button", "Work locally", { exact: true }).tap();
    const { cli } = makeState(T3_HOME);
    // The same thread runs its first message in the project folder.
    await expect
      .poll(
        async () => {
          const shown = await runPromise(cli(["thread", "show", threadId, "--json"]));
          const result = JSON.parse(shown.stdout) as {
            thread: { worktreePath: string | null };
            messages: Array<{ role: string; text: string }>;
          };
          return {
            worktreePath: result.thread.worktreePath,
            prompts: result.messages.filter((message) => message.role === "user").length,
            replied: result.messages.some((message) => message.role === "assistant"),
          };
        },
        { timeout: 30_000 },
      )
      .toEqual({ worktreePath: null, prompts: 1, replied: true });
    const listed = await runPromise(cli(["thread", "list", "--project", project, "--json"]));
    expect((JSON.parse(listed.stdout) as Array<unknown>).length).toBe(2);
    await app.screenshot("first-message-running-locally");
  },
);
