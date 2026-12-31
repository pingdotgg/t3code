import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, ThreadId } from "@dume/contracts/baseSchemas";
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

test(
  "Deleting a thread keeps a worktree another thread joined during confirmation",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    await dume.thread({ project, title: "Other work", messages: ["Start"] });
    const started = await runPromise(
      makeState(DUME_HOME).cli([
        "thread",
        "start",
        project,
        "Start",
        "--title",
        "Work to delete",
        "--worktree",
        "main",
        "--provider",
        "devReplay",
        "--model",
        "multi-turn",
        "--wait",
        "--json",
      ]),
    );
    const { threadId } = decodeThread(started.stdout);
    const worktree = (
      await runPromise(run("git", ["worktree", "list", "--porcelain"], { cwd: project }))
    ).stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))[1]
      ?.slice("worktree ".length);
    if (!worktree) throw new Error("The thread has no linked worktree");

    await dume.open({ threadId });
    await screen.getByRole("button", "Thread actions for Work to delete").tap();
    await screen.getByRole("menuitem", "Delete", { exact: true }).tap();
    const dialog = screen.getByRole("alertdialog");
    await dialog.getByText('Delete thread "Work to delete"?', { exact: false }).waitFor();
    await dialog.getByRole("button", "Confirm", { exact: true }).tap();
    await dialog.getByText("Delete the worktree too?", { exact: false }).waitFor();

    const newOwner = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        const projection = yield* client["orchestration.getThreadProjection"]({
          threadId: ThreadId.make(threadId),
        });
        return yield* client["orchestration.launchThread"]({
          commandId: CommandId.make(yield* (yield* SecureRandom.SecureRandom).uuidV4()),
          projectId: projection.thread.projectId,
          title: "Continuing work",
          modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "existing_worktree", worktreePath: worktree },
        });
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
    );
    const notes = `${worktree}/uncommitted-notes.txt`;
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(notes, "keep me\n")),
    );
    await dialog.getByRole("button", "Confirm", { exact: true }).tap();
    await screen
      .getByRole("button", "Thread actions for Work to delete")
      .waitFor({ state: "hidden" });

    await dume.open({ threadId: newOwner.threadId });
    await screen.getByRole("button", "Thread actions for Continuing work").waitFor();
    await app.screenshot("continuing-thread-after-other-thread-deleted");
    expect(await runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(notes)))).toBe(
      true,
    );
  },
);
