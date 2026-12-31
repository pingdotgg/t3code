/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "Reopening a repository row picks up changes made while it was closed",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await runPromise(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectory({ prefix: "scenario-vcs-repositories-" })),
      ),
    );
    try {
      const repository = `${project}/library`;
      const git = (...args: string[]) => run("git", args, { cwd: repository });
      const file = `${repository}/source.txt`;
      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(repository);
          yield* git("init", "--initial-branch=main");
          yield* fs.writeFileString(file, "original\n");
          yield* git("add", "source.txt");
          yield* git(
            "-c",
            "user.name=Scenario",
            "-c",
            "user.email=scenario@example.invalid",
            "commit",
            "-m",
            "Initial commit",
          );
          yield* fs.writeFileString(file, "original\nfirst\n");
          yield* git("add", "source.txt");
        }),
      );

      const added = await runPromise(
        makeState(DUME_HOME).cli([
          "project",
          "add",
          project,
          "--title",
          "demo",
          "--track",
          repository,
        ]),
      );
      const projectId = /Added project (\S+) /.exec(added.stdout)?.[1];
      if (!projectId) throw new Error("The fixture project was not added.");
      dume.trackProject(projectId);
      await browser.addInitScript(() => {
        const send = WebSocket.prototype.send;
        const watched = new WeakSet<WebSocket>();
        const subscriptions = new Set<string>();
        WebSocket.prototype.send = function (data) {
          if (typeof data === "string") {
            for (const request of [JSON.parse(data)].flat()) {
              if (
                request?.tag === "subscribeVcsStatus" &&
                request.payload?.cwd?.endsWith("/library")
              ) {
                subscriptions.add(String(request.id));
                delete document.documentElement.dataset.libraryStatus;
              }
            }
          }
          if (!watched.has(this)) {
            watched.add(this);
            this.addEventListener("message", (event) => {
              if (typeof event.data !== "string") return;
              for (const response of [JSON.parse(event.data)].flat()) {
                if (
                  response?._tag === "Exit" &&
                  subscriptions.delete(String(response.requestId)) &&
                  subscriptions.size === 0
                ) {
                  document.documentElement.dataset.libraryStatus = "closed";
                }
              }
            });
          }
          return send.call(this, data);
        };
      });
      await dume.open();
      await screen.getByRole("button", "New thread in demo", { exact: true }).first().tap();
      const details = screen.getByRole("button", "Toggle thread details panel", { exact: true });
      const repositories = screen.getByRole("button", "Other repositories...", { exact: true });
      if ((await details.getAttribute("aria-pressed")) !== "true") await details.tap();
      await repositories.tap();
      await screen.getByRole("menuitem", "library", { exact: true }).tap();
      const row = screen.getByRole("group", { name: "Repository library", exact: true });
      await row.getByText("+1", { exact: true }).waitFor();
      await row.getByRole("button", { expanded: true }).tap();
      await details.tap();
      await browser.locator('html[data-library-status="closed"]').waitFor({ state: "attached" });

      await runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(file, "original\nfirst\nsecond\n");
          yield* git("add", "source.txt");
        }),
      );
      await details.tap();
      await row.getByText("main", { exact: true }).waitFor();
      await app.screenshot("repository-row-after-reopening");
      await expect(row.getByText("+2", { exact: true })).toBeVisible();
    } finally {
      await runPromise(
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.remove(project, { recursive: true, force: true })),
        ),
      );
    }
  },
);
