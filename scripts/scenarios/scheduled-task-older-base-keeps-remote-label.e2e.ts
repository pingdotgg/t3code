import { ProjectSnapshot, ProviderInstanceId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const BASE = "release-old";

test(
  "A scheduled task shows the remote setting for an older local base",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("older-base");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("branch", BASE);
    await git("remote", "add", "origin", ".");
    await git("fetch", "--quiet", "origin");
    await git("branch", "--set-upstream-to", `origin/${BASE}`, BASE);
    await runPromise(
      run(
        "git",
        [
          "-c",
          "user.name=Scenario",
          "-c",
          "user.email=scenario@example.invalid",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          "Newer commit",
        ],
        { cwd: project, env: { ...process.env, GIT_COMMITTER_DATE: "2099-01-01T00:00:00Z" } },
      ),
    );
    for (let index = 0; index < 105; index++) {
      await git("branch", `${BASE}-fix-${String(index).padStart(3, "0")}`);
    }

    const origin = app.baseUrl ?? "";
    const { task } = await runPromise(
      Effect.gen(function* () {
        const issued = yield* makeState(T3_HOME).cli(["auth", "session", "issue", "--token-only"]);
        const { projects } = yield* HttpClient.execute(
          HttpClientRequest.get(`${origin}/api/projects`).pipe(
            HttpClientRequest.bearerToken(issued.stdout.trim()),
          ),
        ).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(ProjectSnapshot)),
        );
        const demo = projects.find((entry) => entry.title === "older-base");
        if (!demo) throw new Error("The fixture project was not added.");
        const client = yield* rpcClient(T3_HOME, origin);
        return yield* client["scheduledTasks.upsert"]({
          title: "Check older release",
          prompt: "Check the release",
          enabled: false,
          schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1] },
          projectId: demo.id,
          workspaceStrategy: { type: "worktree", baseRef: BASE, startFromOrigin: true },
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "showcase" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
    );

    await t3.open(`/settings/scheduled-tasks?taskId=${encodeURIComponent(task.id)}`);
    const picker = screen.getByRole("combobox", "Base branch");
    await picker.tap();
    await screen.getByRole("option", /^release-old-\s*fix-000$/).waitFor();
    await screen.getByRole("switch", "Start worktree from remote").waitFor();
    await screen.getByPlaceholder("Search refs...").press("Escape");
    await app.screenshot("saved-base-branch");
    const deleteTask = Effect.gen(function* () {
      const client = yield* rpcClient(T3_HOME, origin);
      yield* client["scheduledTasks.delete"]({ id: task.id });
    });
    await Promise.resolve(expect(picker).toContainText("(remote)")).finally(() =>
      runPromise(Effect.scoped(deleteTask)),
    );
  },
);
