import { CommandId, EnvironmentHttpApi } from "@l3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { L3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./l3.ts";

test(
  "A file inside the workspace opens in the right panel from a tracked repository diff",
  WEB,
  async ({ l3, app, browser, screen }) => {
    const project = await l3.project("demo", { ".gitignore": "/api/\n" });
    const repository = `${project}/api`;
    const file = "api-notes.txt";
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(repository);
        const git = (...args: string[]) => run("git", args, { cwd: repository });
        yield* git("init", "--initial-branch=main");
        yield* fs.writeFileString(`${repository}/${file}`, "Original API notes\n");
        yield* git("add", file);
        yield* git(
          "-c",
          "user.name=Scenario",
          "-c",
          "user.email=scenario@example.invalid",
          "commit",
          "-m",
          "API baseline",
        );
        yield* fs.writeFileString(`${repository}/${file}`, "Updated API notes\n");
      }),
    );
    await l3.open("/");
    await screen.getByRole("textbox").waitFor();
    await runPromise(
      Effect.gen(function* () {
        const { stdout } = yield* makeState(L3_HOME).cli([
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
    const thread = await l3.thread({ project, title: "Inspect API changes", messages: ["first"] });
    await l3.open(thread);

    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByText("Diff", { exact: true }).tap();
    await screen.getByRole("button", /^Diff scope:/).tap();
    await screen.getByRole("menuitemradio", "Uncommitted", { exact: true }).tap();
    await screen.getByRole("button", /^Repository:/).tap();
    await screen.getByRole("menuitemradio", "api", { exact: true }).tap();
    await browser.locator("[data-title]").filter({ hasText: file }).click();

    await app.screenshot("right-panel-after-opening-tracked-file");
    await expect(screen.getByRole("button", `Close ${file}`, { exact: true })).toBeVisible();
  },
);
