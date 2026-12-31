import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ProjectId, ThreadId } from "@dume/contracts/baseSchemas";
import { ProviderInstanceId } from "@dume/contracts/providerInstance";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { DUME_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./dume.ts";

const decodeThread = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);
const uuid = Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());

/** Starts a second thread in `worktreePath` and archives the first one. */
const shareThenArchive = Effect.fn("scenario.shareThenArchive")(
  function* (origin: string, archivedThreadId: string, worktreePath: string, model: string) {
    const client = yield* rpcClient(DUME_HOME, origin);
    const archived = yield* client["orchestration.getThreadProjection"]({
      threadId: ThreadId.make(archivedThreadId),
    });
    const launched = yield* client["orchestration.launchThread"]({
      commandId: CommandId.make(yield* uuid),
      projectId: ProjectId.make(archived.thread.projectId),
      title: "Active thread",
      modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "existing_worktree", worktreePath },
    });
    yield* client["orchestration.dispatchCommand"]({
      type: "thread.archive",
      commandId: CommandId.make(yield* uuid),
      threadId: ThreadId.make(archivedThreadId),
    });
    return launched.threadId;
  },
  Effect.scoped,
  Effect.provide(NodeCrypto.layer),
);

test(
  "Deleting a thread keeps a worktree an archived thread still uses",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const git = async (...args: string[]) =>
      (await runPromise(run("git", args, { cwd: project }))).stdout.trim();
    const start = (model: string) =>
      runPromise(
        makeState(DUME_HOME).cli([
          "thread",
          "start",
          project,
          "Start",
          "--title",
          "Archived owner",
          "--worktree",
          "main",
          "--provider",
          "devReplay",
          "--model",
          model,
          "--wait",
          "--json",
        ]),
      ).then((result) => ({ result, model }));
    const started = await start("default").catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return start("showcase");
    });
    const worktree = (await git("worktree", "list", "--porcelain"))
      .split("\n")
      .filter((line) => line.startsWith("worktree "))[1]
      ?.slice("worktree ".length);
    if (!worktree) throw new Error("The thread has no linked worktree");
    const untracked = `${worktree}/uncommitted-notes.txt`;
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(untracked, "keep me\n")),
    );

    const activeThreadId = await runPromise(
      shareThenArchive(
        app.baseUrl ?? "",
        decodeThread(started.result.stdout).threadId,
        worktree,
        started.model,
      ),
    );

    await dume.open({ threadId: activeThreadId });
    await screen.getByRole("button", "Thread actions for Active thread").tap();
    await screen.getByRole("menuitem", "Delete", { exact: true }).tap();
    const dialog = screen.getByRole("alertdialog");
    await dialog.getByText(`Delete thread "Active thread"?`, { exact: false }).waitFor();
    await dialog.getByRole("button", "Confirm", { exact: true }).tap();

    // The archived thread still owns the checkout, so nothing may offer to remove it.
    const offer = screen.getByText("Delete the worktree too?", { exact: false });
    const deleted = screen.getByRole("button", "Thread actions for Active thread");
    await expect
      .poll(async () => (await offer.isVisible()) || !(await deleted.isVisible()))
      .toBe(true);
    await app.screenshot("after-deleting-the-active-thread");
    const offered = await offer.isVisible();
    const fileExists = () =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(untracked)));
    if (offered) {
      await screen.getByRole("alertdialog").getByRole("button", "Confirm", { exact: true }).tap();
      await expect.poll(fileExists).toBe(false);
      await app.screenshot("after-accepting-the-worktree-removal");
    }
    expect(offered).toBe(false);
    expect(await fileExists()).toBe(true);
  },
);
