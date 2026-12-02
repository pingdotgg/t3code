/// <reference lib="dom" />
import { CommandId, EnvironmentHttpApi } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Diff review annotations stay in the repository they were added to",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      ".gitignore": "/api/\n",
      "notes.txt": "Original root notes\n",
    });
    const repository = `${project}/api`;
    const git = (...args: string[]) => run("git", args, { cwd: repository });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(repository);
        yield* git("init", "--initial-branch=main");
        yield* fs.writeFileString(`${repository}/notes.txt`, "Original API notes\n");
        yield* git("add", "notes.txt");
        yield* git(
          "-c",
          "user.name=Scenario",
          "-c",
          "user.email=scenario@example.invalid",
          "commit",
          "-m",
          "API baseline",
        );

        const { stdout } = yield* makeState(T3_HOME).cli([
          "auth",
          "session",
          "issue",
          "--token-only",
        ]);
        const headers = { authorization: `Bearer ${stdout.trim()}` };
        const client = yield* HttpApiClient.make(EnvironmentHttpApi, { baseUrl: app.baseUrl });
        const { projects } = yield* client.projects.snapshot({ headers });
        const entry = projects.find(({ workspaceRoot }) => workspaceRoot === project);
        if (!entry) throw new Error("The scenario project was not registered");
        yield* client.projects.mutate({
          headers,
          payload: {
            type: "project.update",
            commandId: CommandId.make(`track-api-${entry.id}`),
            projectId: entry.id,
            trackFolders: [{ path: repository, name: "api" }],
          },
        });
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    const thread = await t3.thread({
      project,
      title: "Review two repositories",
      messages: ["Start"],
    });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${project}/notes.txt`, "Updated root notes\n");
        yield* fs.writeFileString(`${repository}/notes.txt`, "Updated API notes\n");
      }),
    );

    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Diff", { exact: true }).tap();
    await screen.getByRole("button", "Diff scope: Changes").tap();
    await screen.getByRole("menuitemradio", "Uncommitted", { exact: true }).tap();
    await screen.getByRole("button", "Expand notes.txt").tap();

    const addedLine = () =>
      browser.evaluate(
        () =>
          document
            .querySelector("diffs-container")
            ?.shadowRoot?.querySelector('[data-line="1"][data-line-type="change-addition"]')
            ?.textContent?.trim() ?? null,
      );
    const point = (selector: string) =>
      browser.evaluate((selector) => {
        const box = document
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector(selector)
          ?.getBoundingClientRect();
        return box?.width && box.height
          ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          : null;
      }, selector);

    await expect.poll(addedLine).toBe("Updated root notes");
    const line = await point('[data-column-number="1"][data-line-type="change-addition"]');
    if (!line) throw new Error("The changed line gutter is unavailable");
    await browser.mouse.move(line.x, line.y);
    await expect.poll(() => point("[data-utility-button]")).not.toBeNull();
    const comment = await point("[data-utility-button]");
    if (!comment) throw new Error("The diff comment control is unavailable");
    await browser.mouse.move(comment.x, comment.y);
    await browser.mouse.down();
    await browser.mouse.up();
    await screen.getByRole("textbox", "Comment on lines +1").focus();
    await browser.keyboard.type("Root review only.");
    await screen.getByRole("button", "Comment", { exact: true }).tap();

    const annotation = browser
      .locator("[data-diff-comment-annotation]")
      .filter({ hasText: "Root review only." });
    await annotation.waitFor();
    await screen.getByRole("button", /^Repository:/).tap();
    await screen.getByRole("menuitemradio", "api", { exact: true }).tap();
    await screen.getByRole("button", "Repository: api", { exact: true }).waitFor();
    const expand = screen.getByRole("button", "Expand notes.txt");
    await screen.getByRole("button", "Refresh diff", { exact: true }).waitFor();
    if (await expand.isVisible()) await expand.tap();
    await expect.poll(addedLine).toBe("Updated API notes");
    await app.screenshot("same-path-in-the-other-repository");
    expect(await annotation.count()).toBe(0);

    await screen.getByRole("button", "Repository: api", { exact: true }).tap();
    await browser.locator('[role="menuitemradio"]').first().click();
    await screen.getByRole("button", "Refresh diff", { exact: true }).waitFor();
    if (await expand.isVisible()) await expand.tap();
    await expect.poll(addedLine).toBe("Updated root notes");
    await annotation.waitFor();
  },
);
