import { CommandId } from "@dume/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@dume/contracts/environmentHttp";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./dume.ts";

test(
  "Returning to Diff keeps the selected commit in its repository",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const repository = `${project}/../api`;
    const git = (...args: string[]) => run("git", args, { cwd: repository });
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(repository);
        yield* git("init", "--initial-branch=main");
        const commit = (subject: string) =>
          git(
            "-c",
            "user.name=Scenario",
            "-c",
            "user.email=scenario@example.invalid",
            "commit",
            "-m",
            subject,
          );
        yield* fs.writeFileString(`${repository}/README.md`, "API baseline\n");
        yield* git("add", "README.md");
        yield* commit("API baseline");
        yield* git("switch", "-c", "api-topic");
        yield* fs.writeFileString(
          `${repository}/api-notes.txt`,
          "Notes only in the API repository\n",
        );
        yield* git("add", "api-notes.txt");
        yield* commit("Add API notes");
      }),
    );
    await dume.open("/");
    await screen.getByRole("textbox").waitFor();
    await runPromise(
      Effect.gen(function* () {
        const { stdout } = yield* makeState(DUME_HOME).cli([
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
    const thread = await dume.thread({
      project,
      title: "Inspect API history",
      messages: ["first"],
    });

    await dume.open(thread);

    await screen.getByRole("button", "Toggle right panel", { exact: true }).tap();
    await screen.getByRole("button", "Files F", { exact: true }).tap();
    await screen.getByRole("button", "Add panel surface").tap();
    await screen.getByRole("menuitem", /^Diff/).tap();
    await screen.getByRole("button", /^Repository:/).tap();
    await screen.getByRole("menuitemradio", "api", { exact: true }).tap();
    await screen.getByRole("combobox", /^Change comparison target/).tap();
    await screen.getByRole("option", "main", { exact: true }).tap();
    const file = screen.getByRole("button", /^(Expand|Collapse) api-notes\.txt$/);
    await file.waitFor();
    await screen.getByRole("button", /^Diff scope:/).tap();
    await screen.getByRole("menuitem", "Commits", { exact: true }).hover();
    await screen.getByRole("menuitemradio", /Add API notes/).tap();
    await screen.getByRole("button", "Diff scope: Add API notes", { exact: true }).waitFor();
    await file.waitFor();

    await screen.getByRole("button", "Files", { exact: true }).tap();
    await screen.getByRole("button", "Diff", { exact: true }).tap();
    await screen.getByRole("button", /^Repository:/).waitFor();
    await app.screenshot("commit-after-returning-to-diff");
    await expect(file).toBeVisible();
    await expect(screen.getByRole("button", "Repository: api", { exact: true })).toBeVisible();
    await expect(
      screen.getByRole("button", "Diff scope: Add API notes", { exact: true }),
    ).toBeVisible();
  },
);
