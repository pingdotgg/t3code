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
  "An inline diff comment stays on the repository it was written in",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "README.md": "Main baseline\n" });
    const repository = `${project}/../api`;
    const git = (...args: string[]) => run("git", args, { cwd: repository });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(repository);
        yield* git("init", "--initial-branch=main");
        yield* fs.writeFileString(`${repository}/README.md`, "API baseline\n");
        yield* git("add", "README.md");
        yield* git(
          "-c",
          "user.name=Scenario",
          "-c",
          "user.email=scenario@example.invalid",
          "commit",
          "-m",
          "API baseline",
        );
      }),
    );
    await t3.open("/");
    await screen.getByRole("textbox").waitFor();
    await runPromise(
      Effect.gen(function* () {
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
      title: "Review both repositories",
      messages: ["first"],
    });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${project}/README.md`, "Main repository change\n");
        yield* fs.writeFileString(`${repository}/README.md`, "API repository change\n");
      }),
    );

    await t3.open(thread);

    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByText("Diff", { exact: true }).tap();
    await screen.getByRole("button", /^Diff scope:/).tap();
    await screen.getByRole("menuitemradio", "Uncommitted", { exact: true }).tap();
    await screen.getByRole("button", "Expand README.md", { exact: true }).tap();
    await screen.getByText("Main repository change", { exact: true }).waitFor();
    await browser.locator('[data-column-number="1"][data-line-type="change-addition"]').hover();
    await browser.locator("[data-gutter-utility-slot] button").click();
    const text = "This wording belongs to the main repository";
    await screen.getByRole("textbox", /^Comment on lines/).fill(text);
    await screen.getByRole("button", "Comment", { exact: true }).tap();
    const inlineComment = browser
      .locator("[data-diff-comment-annotation]")
      .getByText(text, { exact: true });
    await inlineComment.waitFor();

    await screen.getByRole("button", /^Repository:/).tap();
    await screen.getByRole("menuitemradio", "api", { exact: true }).tap();
    const expand = screen.getByRole("button", "Expand README.md", { exact: true });
    await screen.getByRole("button", /^(Expand|Collapse) README\.md$/).waitFor();
    if (await expand.isVisible()) await expand.tap();
    await screen.getByText("API repository change", { exact: true }).waitFor();

    await app.screenshot("api-diff-after-switching-repositories");
    await expect(inlineComment).toBeHidden();

    await screen.getByRole("button", /^Repository:/).tap();
    await screen.getByRole("menuitemradio", "demo", { exact: true }).tap();
    await screen.getByRole("button", /^(Expand|Collapse) README\.md$/).waitFor();
    if (await expand.isVisible()) await expand.tap();
    await screen.getByText("Main repository change", { exact: true }).waitFor();
    await inlineComment.waitFor();
  },
);
