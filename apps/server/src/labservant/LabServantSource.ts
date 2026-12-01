import {
  LABSERVANT_SOURCE_TARGET,
  LabServantCommandError,
  type LabServantError,
  type LabServantJobSummary,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantJobs from "./LabServantJobs.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { parseEnv } from "./lib/envfile.ts";

/**
 * Fast-forwards the source checkout's master, restores build artifacts, checks the
 * manifest and migrates. Commits `sourceReady: false` before the fast-forward (A3).
 * Port of `source.ts` and the source parts of `git.ts`.
 */
export class LabServantSource extends Context.Service<
  LabServantSource,
  { readonly update: Effect.Effect<LabServantJobSummary, LabServantError> }
>()("t3/labservant/LabServantSource") {}

/** Files under vendor/ that composer rewrites although they are committed. */
const SOURCE_ARTIFACTS = [
  "vendor/composer/autoload_classmap.php",
  "vendor/composer/autoload_files.php",
  "vendor/composer/autoload_static.php",
  "vendor/composer/installed.php",
  "vendor/pest-plugins.json",
];

/**
 * Serializes work that reads or moves the source checkout: source updates, clones
 * for new environments and fetches of master.
 */
const SOURCE_CHECKOUT_LOCK = "source-checkout";

/** Environment jobs that read the source checkout while they run. */
const SETUP_KINDS = new Set(["create", "finish-setup"]);

const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
const FETCH_TIMEOUT: Duration.Input = "15 minutes";
const GIT_TIMEOUT: Duration.Input = "2 minutes";

/** A check that stopped the update before it changed anything it shouldn't. */
const refused = (explanation: string) =>
  new LabServantCommandError({
    command: "source update",
    exitCode: null,
    signal: "refused",
    output: explanation,
  });

const restoredText = (restored: ReadonlyArray<string>) =>
  restored.length > 0 ? `Restored ${restored.join(", ")}` : "No generated files needed restoring.";

/** Git in the source checkout as a source update needs it. */
export function makeSourceGit(exec: LabServantExec.LabServantExec["Service"], source: string) {
  const git = (args: ReadonlyArray<string>, timeout = GIT_TIMEOUT) =>
    exec
      .run(["git", ...args], { cwd: source, env: GIT_ENV, timeout })
      .pipe(Effect.map((out) => out.trimEnd()));

  const onMaster = (explanation: string) =>
    git(["branch", "--show-current"]).pipe(
      Effect.flatMap((branch) =>
        branch.trim() === "master" ? Effect.void : Effect.fail(refused(explanation)),
      ),
    );

  const assertClean = Effect.gen(function* () {
    yield* onMaster("The source must stay on master. Switch it back before updating or cloning.");
    if ((yield* git(["status", "--porcelain", "--untracked-files=normal"])).trim() !== "")
      return yield* new LabServantRefusal({ reason: "dirty-checkout" });
  });

  /** Puts composer's rewrites of committed vendor files back; any other change refuses. */
  const restoreArtifacts = Effect.gen(function* () {
    yield* onMaster("The source must stay on master before restoring generated files.");
    const status = yield* git(["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
    const changed: string[] = [];
    for (const entry of status.split("\0").filter(Boolean)) {
      const file = /^ ?M (.+)$/.exec(entry)?.[1];
      if (file === undefined || !SOURCE_ARTIFACTS.includes(file))
        return yield* new LabServantRefusal({ reason: "dirty-checkout" });
      changed.push(file);
    }
    if (changed.length > 0)
      yield* git(["restore", "--source=HEAD", "--worktree", "--", ...changed]);
    return changed as ReadonlyArray<string>;
  });

  /**
   * Fetches master and fast-forwards to it; never resets or rebases. `beforeMerge`
   * runs after every check passed and before the checkout moves.
   */
  const fastForward = Effect.fn("LabServantSource.fastForward")(function* <E>(
    beforeMerge: Effect.Effect<void, E>,
  ) {
    yield* assertClean;
    const before = yield* git(["rev-parse", "HEAD"]);
    yield* git(
      ["fetch", "--no-tags", "origin", "+refs/heads/master:refs/remotes/origin/master"],
      FETCH_TIMEOUT,
    );
    const master = yield* git(["rev-parse", "refs/remotes/origin/master"]);
    yield* assertClean;
    const ahead = Number(yield* git(["rev-list", "--count", `${master}..${before}`]));
    if (!Number.isFinite(ahead) || ahead > 0)
      return yield* refused(
        "Source master has local commits. Resolve them before updating; no reset or rebase was performed.",
      );
    yield* beforeMerge;
    yield* git(["merge", "--ff-only", "--no-edit", master]);
    return { before, after: yield* git(["rev-parse", "HEAD"]) };
  });

  return { assertClean, restoreArtifacts, fastForward };
}

const isActive = (job: LabServantStore.StoredJob) =>
  job.status === "running" || job.status === "queued";

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const exec = yield* LabServantExec.LabServantExec;
  const jobs = yield* LabServantJobs.LabServantJobs;
  const store = yield* LabServantStore.LabServantStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const setSourceReady = (ready: boolean) =>
    store.commit({ source: true }, (state) => {
      state.sourceReady = ready;
    });

  const migrate = Effect.fn("LabServantSource.migrate")(function* (
    source: string,
    output: (chunk: string) => Effect.Effect<void>,
  ) {
    const text = yield* fileSystem
      .readFileString(path.join(source, ".env"))
      .pipe(Effect.orElseSucceed(() => ""));
    const config = parseEnv(text);
    if (
      config.DATABASE_URL ||
      config.DB_CONNECTION !== "mysql" ||
      !["127.0.0.1", "localhost"].includes(config.DB_HOST || "") ||
      !config.DB_DATABASE
    )
      return yield* refused("Source migrations require a configured local MySQL database.");
    return yield* exec.artisan(source, ["migrate", "--force"], { onOutput: output });
  });

  const program = Effect.fn("LabServantSource.program")(function* (
    ctx: LabServantJobs.JobContext,
    source: string,
  ) {
    const git = makeSourceGit(exec, source);
    const wasReady = (yield* store.read).sourceReady !== false;
    if (!wasReady)
      yield* ctx.step("Restore files generated by the previous source update", () =>
        git.restoreArtifacts.pipe(Effect.map(restoredText)),
      );
    let range = "";
    yield* ctx.step("Fetch GitHub master and fast-forward the source", () =>
      git.fastForward(setSourceReady(false)).pipe(
        Effect.map(({ before, after }) => {
          if (before === after) return "Already up to date.";
          range = `${before.slice(0, 8)}..${after.slice(0, 8)}`;
          return `Fast-forwarded ${range}.`;
        }),
      ),
    );
    if (range !== "" || !wasReady) {
      yield* ctx.step("Rebuild the PHP autoloader from committed dependencies", (step) =>
        exec.run(["composer", "dump-autoload", "--no-interaction", "--no-scripts"], {
          cwd: source,
          env: { APP_ENV: "local" },
          onOutput: step.output,
        }),
      );
      // Frontend assets are committed on master; source updates never install or build them.
      yield* ctx.step("Verify master’s committed frontend assets", () =>
        fileSystem.exists(path.join(source, "public/build/manifest.json")).pipe(
          Effect.orElseSucceed(() => false),
          Effect.flatMap((found) =>
            found
              ? Effect.void
              : Effect.fail(
                  refused(
                    "Master has no committed frontend build (public/build/manifest.json). Nothing was migrated.",
                  ),
                ),
          ),
        ),
      );
      yield* ctx.step("Discover PHP packages", (step) =>
        exec.artisan(source, ["package:discover"], { onOutput: step.output }),
      );
      yield* ctx.step("Clear the configuration cache", () =>
        exec.artisan(source, ["config:clear"]),
      );
    }
    yield* ctx.step("Run source database migrations", (step) => migrate(source, step.output));
    yield* ctx.step("Restore generated dependency files", () =>
      git.restoreArtifacts.pipe(Effect.map(restoredText)),
    );
    yield* git.assertClean;
    yield* setSourceReady(true);
    yield* ctx.summary(range === "" ? "Already up to date" : `Updated ${range}`);
  });

  const update = Effect.gen(function* () {
    const { sourcePath } = yield* core.context;
    const state = yield* store.read;
    // Creation reads the source checkout, its node_modules and client databases.
    if (state.jobs.some((job) => isActive(job) && SETUP_KINDS.has(job.kind ?? "")))
      return yield* new LabServantRefusal({ reason: "busy" });
    return yield* jobs.enqueue(
      LABSERVANT_SOURCE_TARGET,
      { kind: "source-update", title: "Update source master" },
      (ctx) => jobs.lock(SOURCE_CHECKOUT_LOCK, 1, program(ctx, sourcePath)),
    );
  }).pipe(Effect.withSpan("LabServantSource.update"));

  return LabServantSource.of({ update });
});

export const layer = Layer.effect(LabServantSource, make);
