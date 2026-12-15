import * as NodeNet from "node:net";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

test(
  "Stack recovery controls appear after a conflict stops the running update",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("stack-recovery");
    const git = (...args: string[]) =>
      runPromise(run("git", args, { cwd: project })).then(({ stdout }) => stdout.trim());
    const connected = Promise.withResolvers<void>();
    const sockets = new Set<NodeNet.Socket>();
    const server = NodeNet.createServer((socket) => {
      sockets.add(socket);
      connected.resolve();
    });
    using _gate = {
      [Symbol.dispose]() {
        for (const socket of sockets) socket.destroy();
        server.close();
      },
    };
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing rebase hook port");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cmd = (...args: string[]) => run("git", args, { cwd: project });
        const commit = (...args: string[]) =>
          cmd(
            "-c",
            "user.name=Scenario",
            "-c",
            "user.email=scenario@example.invalid",
            "commit",
            ...args,
          );
        const main = (yield* cmd("rev-parse", "HEAD")).stdout.trim();
        const remote = `${project}.git`;
        yield* run("git", ["init", "--bare", "--initial-branch=main", remote]);
        yield* cmd("remote", "add", "origin", remote);
        yield* cmd("checkout", "-b", "feature/parent");
        yield* fs.writeFileString(`${project}/parent.txt`, "Parent\n");
        yield* cmd("add", "parent.txt");
        yield* commit("-m", "Add parent");
        const parent = (yield* cmd("rev-parse", "HEAD")).stdout.trim();
        yield* cmd("checkout", "-b", "feature/top");
        yield* fs.writeFileString(`${project}/conflict.txt`, "Top version\n");
        yield* cmd("add", "conflict.txt");
        yield* commit("-m", "Add top");
        yield* cmd("checkout", "feature/parent");
        yield* fs.writeFileString(`${project}/conflict.txt`, "Parent version\n");
        yield* cmd("add", "conflict.txt");
        yield* commit("-m", "Change parent");
        yield* cmd("push", "origin", "main", "feature/parent", "feature/top");
        yield* cmd("checkout", "feature/top");
        yield* fs.writeFileString(
          `${project}/.git/t3-branch-stacks.json`,
          yield* encodeJson([
            {
              base: "main",
              baseRef: "refs/heads/main",
              remote: "origin",
              layers: [
                { branch: "feature/parent", parentHead: main, remoteHead: null },
                { branch: "feature/top", parentHead: parent, remoteHead: null },
              ],
            },
          ]),
        );
        const hook = `${project}/.git/hooks/pre-rebase`;
        const gate = `${project}/.git/hooks/rebase-gate.cjs`;
        yield* fs.writeFileString(
          gate,
          `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.resume();`,
        );
        yield* fs.writeFileString(
          hook,
          `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"\n`,
        );
        yield* fs.chmod(hook, 0o755);
      }),
    );
    const thread = await t3.thread({ project, title: "Stack recovery", messages: ["first"] });
    await t3.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    if (
      !(await browser.evaluate(() => document.querySelector("[data-thread-details-card]") !== null))
    )
      await screen.getByRole("button", "Toggle thread details panel").tap();
    await screen.getByRole("button", "Update stack", { exact: true }).tap();
    await connected.promise;
    await browser.evaluate(async (cwd: string) => {
      const gitPath = "/src/state/git.ts";
      const registryPath = "/src/rpc/atomRegistry.ts";
      const { gitEnvironment } = await import(gitPath);
      const { appAtomRegistry } = await import(registryPath);
      const atom = gitEnvironment.stackStatus({
        environmentId: window.location.pathname.split("/")[1],
        input: { cwd },
      });
      await new Promise<void>((resolve) => {
        const unsubscribe = appAtomRegistry.subscribe(
          atom,
          (result: { _tag: string; waiting: boolean; value?: { operation: unknown } }) => {
            if (result._tag === "Success" && !result.waiting && result.value?.operation) {
              unsubscribe();
              resolve();
            }
          },
        );
        appAtomRegistry.refresh(atom);
      });
      return null;
    }, project);
    await expect(screen.getByRole("list", "Stack layers")).toBeVisible();
    await app.screenshot("running-stack");
    await expect(screen.getByText("Stack update paused at", { exact: false })).not.toBeVisible();
    await expect(screen.getByRole("button", "Continue", { exact: true })).not.toBeVisible();
    await expect(screen.getByRole("button", "Abort", { exact: true })).not.toBeVisible();
    for (const socket of sockets) socket.end();
    await expect(screen.getByText("Resolve and stage conflicts", { exact: false })).toBeVisible();
    await expect(screen.getByRole("button", "Continue", { exact: true })).toBeEnabled();
    await expect(screen.getByRole("button", "Abort", { exact: true })).toBeEnabled();
    await app.screenshot("paused-stack");
    await screen.getByRole("button", "Abort", { exact: true }).tap();
    await expect(screen.getByRole("button", "Update stack", { exact: true })).toBeEnabled();
    await expect(screen.getByText("Stack update paused at", { exact: false })).not.toBeVisible();
    expect(await git("branch", "--show-current")).toBe("feature/top");
  },
);
