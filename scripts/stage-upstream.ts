#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as DateTime from "effect/DateTime";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { checks, publishVerified } from "./upstream-release.ts";
import { assessMerge, git, prepareRehearsal, RehearsalError } from "./rehearse-upstream.ts";

const source = "https://github.com/pingdotgg/t3code.git";
const encode = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

export const fetchMain = Effect.fn("stageUpstream.fetchMain")(function* (
  dir: string,
  cached: string,
  runGit: typeof git,
) {
  const config = ["-c", "http.followRedirects=false"];
  const head = yield* runGit(
    dir,
    [...config, "ls-remote", "--exit-code", "--refs", source, "refs/heads/main"],
    "https",
  );
  const sha = /^([a-f0-9]{40})\trefs\/heads\/main\n?$/.exec(head.stdout)?.[1];
  if (!sha) return yield* new RehearsalError({ message: "Unexpected upstream main revision." });
  if (sha !== cached) {
    // Negotiate only from the known public tip, never from private T4 history.
    yield* runGit(
      dir,
      [
        ...config,
        "-c",
        "fetch.fsckObjects=true",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--no-auto-maintenance",
        `--negotiation-tip=${cached}`,
        source,
        sha,
      ],
      "https",
    );
    yield* runGit(dir, ["merge-base", "--is-ancestor", cached, sha]);
  }
  return sha;
}, Effect.timeout("10 minutes"));

const oid = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const decodeReview = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      t4: oid,
      tree: oid,
      upstream: oid,
      conflicts: Schema.Array(Schema.Never),
      migrationCollisions: Schema.Array(Schema.Never),
    }),
  ),
);

// Reconstruct the pending review only in the scratch repository. A later upstream tip
// can advance past those conflicts without treating the reviewed tree as approved.
const continueReview = Effect.fn("stageUpstream.continueReview")(function* (
  dir: string,
  t4: string,
  upstream: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const review = yield* decodeReview(yield* fs.readFileString(file));
  if (review.t4 !== t4)
    return yield* new RehearsalError({
      message: "The T4 branch advanced. Refresh or retire the pending review.",
    });
  yield* git(dir, ["merge-base", "--is-ancestor", review.upstream, upstream]);
  yield* git(dir, ["read-tree", t4]);
  const patch = path.join(path.dirname(file), "full-" + review.tree + ".patch");
  yield* git(dir, ["apply", "--cached", "--whitespace=nowarn", "--", patch]);
  if ((yield* git(dir, ["write-tree"])).stdout.trim() !== review.tree)
    return yield* new RehearsalError({
      message: "The review patch does not reproduce its pinned tree.",
    });
  const commit = (yield* git(dir, [
    "-c",
    "user.name=T4 staging",
    "-c",
    "user.email=stage@example.invalid",
    "commit-tree",
    review.tree,
    "-p",
    t4,
    "-p",
    review.upstream,
    "-m",
    "Pending owner review",
  ])).stdout.trim();
  return { commit, review };
});

export const stageUpstream = Effect.fn("stageUpstream")(function* (input: {
  readonly cwd: string;
  readonly output: string;
  readonly stable: string;
  readonly t4: string;
  readonly upstream: string;
  readonly fetch: boolean;
  readonly resolve?: boolean;
  readonly review?: string | undefined;
  readonly channel?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = path.resolve(input.cwd, input.output);
  yield* fs.makeDirectory(output, { recursive: true, mode: 0o700 });
  const channel = input.channel ? path.resolve(input.cwd, input.channel) : undefined;
  for (const directory of channel ? [output, channel] : [output]) {
    const relative = path.relative(yield* fs.realPath(input.cwd), yield* fs.realPath(directory));
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) {
      return yield* new RehearsalError({
        message: "Choose dedicated directories outside the checkout.",
      });
    }
  }
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: output, prefix: ".stage-" });
  const latest = path.join(output, "latest.json");
  const run = {
    startedAt: DateTime.formatIso(yield* DateTime.now),
    source: input.fetch ? source : "local",
    release: "blocked",
    required: [...checks, "owner-approval"],
  };
  const publishStatus = Effect.fn("stageUpstream.status")(function* (details: object) {
    const file = path.join(scratch, "status.json");
    yield* fs.writeFileString(file, yield* encode({ ...run, patch: null, ...details }), {
      mode: 0o600,
    });
    yield* fs.rename(file, latest);
  });
  yield* publishStatus({ status: "running" });
  const stage = Effect.gen(function* () {
    const repo = yield* prepareRehearsal(input);
    yield* git(repo.dir, ["merge-base", "--is-ancestor", repo.stable, repo.t4]);
    const upstream = input.fetch ? yield* fetchMain(repo.dir, repo.upstream, git) : repo.upstream;
    const pending = input.review
      ? yield* continueReview(repo.dir, repo.t4, upstream, path.resolve(input.cwd, input.review))
      : undefined;
    const merged = yield* assessMerge({ ...repo, upstream, t4: pending?.commit ?? repo.t4 });
    const report = pending
      ? {
          ...merged,
          t4: repo.t4,
          carriedReview: pending.review,
          assessment:
            merged.assessment === "blocked" ? ("blocked" as const) : ("owner-review" as const),
        }
      : merged;
    const current = (yield* git(repo.dir, ["rev-parse", `${repo.t4}^{tree}`])).stdout.trim();
    const status =
      report.assessment === "blocked"
        ? "blocked"
        : report.tree === current
          ? "already-included"
          : "staged";
    const writePatch = Effect.fn("stageUpstream.patch")(function* (partial: boolean) {
      const name = `${repo.t4}-${report.tree}${partial ? ".review" : ""}.patch`;
      const file = path.join(scratch, name);
      yield* git(repo.dir, [
        "--literal-pathspecs",
        "diff",
        "--binary",
        "--full-index",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        `--output=${file}`,
        repo.t4,
        report.tree,
        "--",
        ...(partial ? report.resolved : []),
      ]);
      yield* fs.chmod(file, 0o600);
      yield* fs.rename(file, path.join(output, name));
      return name;
    });
    const patch = status === "staged" ? yield* writePatch(false) : null;
    const reviewPatch =
      status === "blocked" && report.resolved.length ? yield* writePatch(true) : null;
    const result =
      channel && !pending && status === "staged"
        ? yield* publishVerified(repo.dir, report, channel)
        : ({ release: "blocked" } as const);
    const required =
      result.release === "published"
        ? []
        : "automatic" in result && result.automatic
          ? checks
          : run.required;
    yield* publishStatus({ status, report, patch, reviewPatch, ...result, required });
    return { status, latest, report, patch, reviewPatch, ...result };
  });
  return yield* stage.pipe(
    Effect.tapError((error) => publishStatus({ status: "failed", error: error.message })),
  );
}, Effect.scoped);

const command = Command.make(
  "stage-upstream",
  {
    t4: Flag.String("t4").pipe(Flag.withDefault("refs/heads/main")),
    stable: Flag.String("stable"),
    output: Flag.String("output"),
    review: Flag.String("review").pipe(
      Flag.withFallbackConfig(Config.String("T4_PENDING_REVIEW")),
      Flag.withDefault(""),
    ),
    channel: Flag.String("channel").pipe(
      Flag.withFallbackConfig(Config.String("T4_RELEASE_CHANNEL")),
      Flag.withDefault(""),
    ),
    resolve: Flag.Boolean("resolve").pipe(Flag.withDefault(false)),
    fetch: Flag.Boolean("fetch").pipe(Flag.withDefault(false)),
  },
  Effect.fn("stageUpstream.command")(function* (flags) {
    const { status, latest, report, release } = yield* stageUpstream({
      ...flags,
      upstream: "refs/remotes/upstream/main",
      cwd: yield* HostProcess.WorkingDirectory,
    });
    yield* Console.log(
      `${status} · T3 ${report.upstream} · proposed ${report.resolved.length} · conflicts ${report.conflicts.length} · migration collisions ${report.migrationCollisions.length} · release ${release} · ${latest}`,
    );
    if (status === "blocked")
      return yield* new RehearsalError({
        message: "Resolve merge or migration conflicts before staging.",
      });
  }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
