import { expect } from "e2e";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "An open scheduled-task branch picker finds newly fetched refs",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const upstream = `${project}-upstream.git`;
    const updater = `${project}-updater`;
    const git = (...args: string[]) => run("git", args, { cwd: project });
    await runPromise(git("init", "--bare", "--initial-branch=main", upstream));
    await runPromise(git("remote", "add", "origin", upstream));
    await runPromise(git("push", "-u", "origin", "main"));
    await runPromise(git("clone", upstream, updater));
    await runPromise(
      git(
        "-C",
        updater,
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Add review base",
      ),
    );

    await dume.open("/settings/scheduled-tasks");
    await screen.getByRole("button", "New task").click();
    await screen.getByRole("combobox", "Base branch").tap();
    const search = screen.getByPlaceholder("Search refs...");
    await screen.getByRole("option", /^main\b/).waitFor();
    await search.fill("review-target");
    await screen.getByText("No refs found.", { exact: true }).waitFor();

    // A second client viewing this project owns the server's background fetch.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl);
        yield* client["server.reportClientActivity"]({
          clientId: "second-project-view",
          clientKind: "web",
          visible: true,
          focused: true,
          recentlyInteracted: true,
          scopes: [{ type: "vcs-status", cwd: project }],
          ttlMs: 90_000,
          observedAt: yield* DateTime.now,
        });
        let pushed = false;
        yield* client.subscribeVcsStatus({ cwd: project }).pipe(
          Stream.mapEffect((event) =>
            Effect.gen(function* () {
              if (event._tag === "localUpdated" || !event.remote?.hasUpstream) return false;
              if (!pushed) {
                yield* git("-C", updater, "push", "origin", "HEAD:main", "HEAD:review-target");
                pushed = true;
                return false;
              }
              return event.remote.behindCount === 1;
            }),
          ),
          Stream.filter((fetched) => fetched),
          Stream.runHead,
        );
        yield* git("show-ref", "--verify", "refs/remotes/origin/review-target");
      }).pipe(Effect.scoped, Effect.timeout("75 seconds")),
    );

    try {
      await expect(screen.getByRole("option", /^origin\/\s*review-target/)).toBeVisible();
    } finally {
      await app.screenshot("scheduled-task-after-background-fetch");
    }
  },
);
