import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { run } from "./shell.ts";
import { environmentId, makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const snapshot = (home: string, origin: string) =>
  runPromise(
    Effect.gen(function* () {
      const client = yield* rpcClient(home, origin);
      const item = yield* client["orchestration.subscribeShell"]({}).pipe(Stream.runHead);
      if (item._tag !== "Some" || item.value.kind !== "snapshot") throw new Error("No snapshot");
      return item.value.snapshot;
    }).pipe(Effect.scoped),
  );

test(
  "A draft link targets the named machine when both machines have the same repo",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const repository = {
      ".git/config": '[remote "origin"]\n\turl = https://github.com/scenario/demo.git\n',
    };
    await t3.project("demo", repository);
    const origin = app.baseUrl ?? "";
    const server = startSecondServer(origin);
    try {
      const { host, token } = await server.ready;
      const remote = makeState(SECOND_HOME);
      const workspaceRoot = await remote.state.project("demo", repository);
      await runPromise(run("git", ["branch", "-m", "remote-base"], { cwd: workspaceRoot }));
      const project = (await snapshot(SECOND_HOME, host)).projects.find(
        (entry) => entry.workspaceRoot === workspaceRoot,
      );
      if (!project) throw new Error("Missing project");

      await t3.open();
      const composer = screen.getByRole("textbox");
      await composer.fill("Keep my local notes");
      await app.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });

      const query = new URLSearchParams({
        environmentId: await runPromise(environmentId(host)),
        projectId: project.id,
        prompt: "Review the failed job\nRead only.",
        branch: "other",
        worktreePath: "/elsewhere",
      });
      await app.open(`/new/draft?${query}`);
      await browser.waitForURL(/\/draft\//);
      await screen.getByRole("combobox", "Branch: remote-base", { exact: true }).first().waitFor();
      await app.screenshot("targeted-draft");
      await expect(composer).toContainText("Review the failed job");
      await expect(composer).toContainText("Read only.");
      const drafts = browser.locator('[data-testid="sidebar-draft-row"]');
      await expect(drafts).toHaveCount(2);
      await expect(drafts.getByText("Keep my local notes")).toHaveCount(1);

      // A real project ID paired with the wrong machine must not select either checkout.
      query.set("environmentId", await runPromise(environmentId(origin)));
      await app.open(`/new/draft?${query}`);
      await screen.getByText(/The selected project is unavailable/).waitFor();
      await app.screenshot("missing-project");
      await expect(drafts).toHaveCount(2);
      expect((await snapshot(T3_HOME, origin)).threads).toHaveLength(0);
      expect((await snapshot(SECOND_HOME, host)).threads).toHaveLength(0);
    } finally {
      await server.stop();
    }
  },
);
