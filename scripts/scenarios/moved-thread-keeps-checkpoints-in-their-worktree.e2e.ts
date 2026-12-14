// oxlint-disable effecttsgo/node-builtin-import -- The scenario checks the destination worktree on disk.
import * as NodeFS from "node:fs";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const decodeLaunched = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test(
  "A thread moved to another worktree never restores the first worktree's files into it",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "shared.txt": "shared\n" });
    const destination = `${project}-b`;
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("switch", "-c", "b");
    NodeFS.writeFileSync(`${project}/b-only.txt`, "only on b\n");
    await git("add", "b-only.txt");
    await git(
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "-m",
      "b",
    );
    await git("switch", "main");
    await git("worktree", "add", destination, "b");
    try {
      // Until its first ACP probe finishes, the replay provider advertises only a placeholder model.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl);
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) => {
              const providers =
                event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses"
                    ? event.payload.providers
                    : [];
              return providers.some(
                (provider) =>
                  provider.instanceId === "devReplay" &&
                  provider.models.some((model) => model.slug === "multi-turn"),
              );
            }),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const started = await runPromise(
        makeState(T3_HOME).cli(
          [
            "thread",
            "start",
            project,
            "Start",
            "--title",
            "Moves worktrees",
            "--worktree",
            "main",
            "--branch",
            "a",
            "--provider",
            "devReplay",
            "--model",
            "multi-turn",
            "--wait",
            "--json",
          ],
          [0, 2],
        ),
      );
      const { threadId } = await runPromise(decodeLaunched(started.stdout));
      await t3.open({ threadId });

      const composer = screen.getByRole("textbox");
      await composer.pressSequentially("Turn one");
      await browser.keyboard.press("Enter");
      const editFromHere = screen.getByRole("button", "Edit from here");
      await expect(editFromHere).toHaveCount(1, { timeout: 60_000 });
      await expect(editFromHere).toBeEnabled({ timeout: 60_000 });

      const branch = browser
        .locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible')
        .first();
      await branch.tap();
      await screen.getByRole("option", /^b\b/).tap();
      await expect(branch.filter({ hasText: /^b$/ })).toBeEnabled({ timeout: 30_000 });

      await composer.pressSequentially("Turn two");
      await browser.keyboard.press("Enter");
      await expect(editFromHere).toHaveCount(2, { timeout: 60_000 });
      await expect(editFromHere.last()).toBeEnabled({ timeout: 60_000 });

      // Turn one's checkpoint was taken in the first worktree, so restoring its files into B is
      // refused; only a conversation rewind is allowed.
      await editFromHere.first().tap();
      await screen.getByRole("button", "Revert files too").tap();
      await expect(editFromHere).toHaveCount(0, { timeout: 60_000 });
      await app.screenshot("after-revert-files-too");
      expect(NodeFS.existsSync(`${destination}/b-only.txt`)).toBe(true);
    } finally {
      await git("worktree", "remove", "--force", destination).catch(() => undefined);
    }
  },
);
