import {
  type LabServantError,
  type LabServantGitOp,
  type LabServantJobSummary,
  isLabServantRefusal,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LabServantCore from "./LabServantCore.ts";
import { LabServantGit } from "./LabServantGit.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";
import * as LabServantSync from "./LabServantSync.ts";
import { branchName, shortName } from "./lib/names.ts";

export interface GitActionInput {
  readonly op: Exclude<LabServantGitOp, "master">;
  readonly branch?: string;
  readonly ref?: string;
  readonly create?: boolean;
  /** Run new migrations after the checkout moves; defaults to true. */
  readonly migrate?: boolean;
}

/**
 * Git jobs that move or update an environment checkout and then sync dependencies,
 * caches and the schema (`LabServantSync.syncAfterChange`). Back to master is
 * `LabServantCommitTests.backToMaster`.
 */
export class LabServantGitActions extends Context.Service<
  LabServantGitActions,
  {
    readonly run: (
      environmentId: string,
      input: GitActionInput,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
  }
>()("t3/labservant/LabServantGitActions") {}

/** A branch name or commit SHA, but nothing Git could read as an option or a range. */
function checkoutReference(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][\w./-]{0,199}$/.test(value.trim()) ||
    value.includes("..")
  )
    throw new LabServantRefusal({
      reason: "invalid-input",
      detail: "Enter a branch name or a commit SHA.",
    });
  return value.trim();
}

const asRefusal = (error: unknown) =>
  isLabServantRefusal(error) ? error : new LabServantRefusal({ reason: "invalid-input" });

const MOVES_CHECKOUT: ReadonlySet<GitActionInput["op"]> = new Set([
  "pull",
  "merge-master",
  "switch",
  "checkout",
]);

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const store = yield* LabServantStore.LabServantStore;
  const sync = yield* LabServantSync.LabServantSync;
  const git = yield* LabServantGit;

  const currentSummary = (jobId: string) =>
    store.read.pipe(
      Effect.map((state) => state.jobs.find((job) => job.id === jobId)?.summary ?? ""),
      Effect.orElseSucceed(() => ""),
    );

  const run = Effect.fn("LabServantGitActions.run")(function* (
    environmentId: string,
    input: GitActionInput,
  ) {
    const env = yield* core.environment(environmentId);
    const { path } = yield* core.workingPath(env.id);
    const city = shortName(env.name);
    if (MOVES_CHECKOUT.has(input.op)) {
      // Moving the checkout now would make the recorded return describe the wrong commit.
      if (env.pendingReturn !== undefined)
        return yield* new LabServantRefusal({
          reason: "pending-return",
          detail: `A return to master in ${env.name} did not finish. Finish it with Back to master (t3 labservant git ${city} master) first.`,
          environmentName: env.name,
        });
      yield* core.assertApplicationDatabase(env);
    }
    const migrate = input.migrate !== false;
    const enqueue = (
      kind: string,
      title: string,
      program: (
        ctx: LabServantJobs.JobContext,
      ) => Effect.Effect<void, LabServantJobs.LabServantJobError>,
    ) => jobs.enqueue(env.id, { kind, title, interruptible: false }, program);

    /** Moves the checkout with `move`, then brings dependencies and the schema along. */
    const moving = (
      kind: string,
      title: string,
      message: string,
      move: Effect.Effect<unknown, LabServantError>,
    ) =>
      enqueue(kind, title, (ctx) =>
        Effect.gen(function* () {
          const before = yield* git.headOf(path);
          yield* ctx.step(message, () => move);
          yield* sync.syncAfterChange(env, ctx, before, { migrate });
        }),
      );

    switch (input.op) {
      case "fetch":
        return yield* enqueue("git:fetch", `Fetch · ${city}`, (ctx) =>
          ctx.step("Fetch all branches from GitHub", () => git.fetch(path)).pipe(Effect.asVoid),
        );
      case "pull":
        return yield* moving(
          "git:pull",
          `Pull · ${city}`,
          "Pull the branch from GitHub (fast-forward only)",
          git.pull(path),
        );
      case "merge-master":
        return yield* moving(
          "git:merge-master",
          `Merge master · ${city}`,
          "Merge origin/master into this branch",
          git.mergeMaster(path),
        );
      case "switch": {
        const branch = yield* Effect.try({
          try: () => branchName(input.branch),
          catch: asRefusal,
        });
        const create = input.create === true;
        return yield* moving(
          "git:switch",
          `${create ? "New branch" : "Switch to"} ${branch} · ${city}`,
          create ? `Create ${branch} from origin/master` : `Switch to ${branch}`,
          git.switchBranch(path, branch, { create }),
        );
      }
      case "checkout": {
        // A branch held by a worktree cannot be switched to, so its head is checked out detached.
        const reference = yield* Effect.try({
          try: () => checkoutReference(input.ref),
          catch: asRefusal,
        });
        return yield* enqueue("git:checkout", `Check out ${reference} · ${city}`, (ctx) =>
          Effect.gen(function* () {
            const before = yield* git.headOf(path);
            const changed = yield* git.trackedChanges(path);
            if (changed.length > 0)
              return yield* new LabServantRefusal({
                reason: "dirty-checkout",
                detail: `${env.name} has uncommitted changes in ${changed.slice(0, 5).join(", ")}. Commit or discard them first; nothing was changed.`,
                environmentName: env.name,
              });
            yield* ctx.step("Fetch branches from GitHub", () =>
              git
                .fetch(path)
                .pipe(
                  Effect.orElseSucceed(
                    () => "Fetch failed; using the branches this checkout already has.",
                  ),
                ),
            );
            let target: { readonly sha: string; readonly from: string } | undefined;
            yield* ctx.step(`Check out ${reference} detached`, (step) =>
              Effect.gen(function* () {
                const found = yield* git.resolveCheckout(path, reference);
                yield* git.checkoutDetached(path, found.sha);
                yield* step.detail(`${found.from} at ${found.sha.slice(0, 10)}`);
                target = found;
              }),
            );
            yield* sync.syncAfterChange(env, ctx, before, { migrate });
            if (target === undefined) return;
            const synced = yield* currentSummary(ctx.jobId);
            yield* ctx.summary(
              `On ${target.from} at ${target.sha.slice(0, 10)} (detached)${synced === "" ? "" : ` · ${synced}`}`,
            );
          }),
        );
      }
    }
  });

  return LabServantGitActions.of({ run });
});

export const layer = Layer.effect(LabServantGitActions, make);
