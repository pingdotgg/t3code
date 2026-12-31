import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "Confirming a push to main does not push a different checkout",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const remote = `${project}/../remote.git`;
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    const commit = (subject: string) =>
      git(
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        subject,
      );
    await git("init", "--bare", "--quiet", "--initial-branch=main", remote);
    await git("remote", "add", "origin", remote);
    await git("push", "--quiet", "-u", "origin", "main");
    await git("remote", "set-head", "origin", "main");
    await git("branch", "feature");
    await git("push", "--quiet", "-u", "origin", "feature");
    await git("switch", "--quiet", "feature");
    await commit("Feature work");
    await git("switch", "--quiet", "main");
    await commit("Main work");

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl!);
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
                provider.models?.some((model) => model.slug === "multi-turn"),
            );
          }),
          Stream.runHead,
        );
      }).pipe(Effect.scoped),
    );
    const thread = await dume.thread({ project, title: "Push work", messages: ["Start"] });
    await dume.open(thread, { threadDetailsItems: { gitActions: true } });
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Push", { exact: true }).tap();
    const confirm = screen.getByRole("button", "Push to main", { exact: true });
    await confirm.waitFor();

    const remoteTip = async (branch: string) =>
      (await git("--git-dir", remote, "rev-parse", branch)).stdout.trim();
    const remoteMainBefore = await remoteTip("main");
    const remoteFeatureBefore = await remoteTip("feature");

    await git("switch", "--quiet", "feature");
    await confirm.tap();
    await screen.getByText(/^Pushed to |^Action failed$/).waitFor();
    await app.screenshot("push-after-checkout");
    const remoteFeature = (
      await git("--git-dir", remote, "log", "-1", "--format=%s", "feature")
    ).stdout.trim();
    expect(remoteFeature).toBe("Initial commit");
    expect(await remoteTip("feature")).toBe(remoteFeatureBefore);
    expect(await remoteTip("main")).toBe(remoteMainBefore);
    await screen.getByText(/main is no longer checked out/).waitFor();
  },
);
