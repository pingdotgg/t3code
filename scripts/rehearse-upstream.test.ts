// oxlint-disable-next-line effecttsgo/node-builtin-import -- Sign disposable release fixtures using the verifier’s Ed25519 format.
import * as NodeCrypto from "node:crypto";
import { statement, translationCorrection } from "./upstream-release.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { rehearse, resolvedPatch } from "./rehearse-upstream.ts";
import { mergeCatalog, mergeManifest, mergeCode } from "./upstream-resolutions.ts";
import { fetchMain, stageUpstream } from "./stage-upstream.ts";

const encodePolicy = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const readStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.String,
      release: Schema.Literal("blocked"),
      patch: Schema.NullOr(Schema.String),
      required: Schema.Array(Schema.String),
    }),
  ),
);

const fixture = Effect.fn("fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { PATH, SystemRoot } = yield* HostProcess.Environment;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream rehearsal " });
  const runGit = Effect.fn("fixture.git")(function* (args: string[]) {
    const child = yield* spawner.spawn(
      ChildProcess.make("git", args, {
        cwd,
        env: {
          PATH,
          SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        stdin: "ignore",
        stderr: "inherit",
      }),
    );
    const result = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    assert.equal(Number(yield* child.exitCode), 0);
    return result.trim();
  }, Effect.scoped);
  const git = (...args: string[]) => runGit(args);
  yield* git("init", "--quiet", "--template=");
  const commit = Effect.fn("fixture.commit")(function* (
    files: Record<string, string>,
    parent?: string,
  ) {
    yield* git("read-tree", parent ?? "--empty");
    for (const [file, text] of Object.entries(files)) {
      const full = path.join(cwd, file);
      yield* fs.makeDirectory(path.dirname(full), { recursive: true });
      yield* fs.writeFileString(full, text);
      yield* git("add", "--force", "--", file);
    }
    return yield* git(
      "commit-tree",
      yield* git("write-tree"),
      "-m",
      "test",
      ...(parent ? ["-p", parent] : []),
    );
  });
  return { git, cwd, commit };
});

it.layer(NodeServices.layer)("upstream rehearsal", (it) => {
  it.effect(
    "reports conflicts deterministically without touching source objects, index or dirty files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { git, cwd, commit } = yield* fixture();
        const file = "file with spaces.txt";
        const base = yield* commit({ [file]: "base" });
        const t4 = yield* commit({ [file]: "fork" }, base);
        const upstream = yield* commit({ [file]: "incoming" }, base);
        yield* fs.writeFileString(path.join(cwd, file), "uncommitted");
        const objects = yield* git("count-objects", "-v");
        const index = yield* git("ls-files", "--stage");
        const report = yield* rehearse({ cwd, t4, upstream });
        assert.equal(report.assessment, "blocked");
        assert.equal(report.base, base);
        assert.deepStrictEqual(report.conflicts, [file]);
        assert.deepStrictEqual(yield* rehearse({ cwd, t4, upstream }), report);
        assert.equal(yield* git("count-objects", "-v"), objects);
        assert.equal(yield* git("ls-files", "--stage"), index);
        assert.equal(yield* fs.readFileString(path.join(cwd, file)), "uncommitted");
        assert.equal(yield* git("for-each-ref"), "");
      }),
  );
  it.effect("blocks duplicate IDs in a clean merge while keeping the T4 ledger separate", () =>
    Effect.gen(function* () {
      const { cwd, commit } = yield* fixture();
      const dir = "apps/server/src/persistence";
      const a = `${dir}/Migrations/130_A.ts`;
      const b = `${dir}/Migrations/130_B.ts`;
      const base = yield* commit({ [`${dir}/T4Migrations/130_C.ts`]: "t4" });
      const t4 = yield* commit({ [a]: "fork" }, base);
      const upstream = yield* commit({ [b]: "incoming" }, base);
      const report = yield* rehearse({ cwd, t4, upstream });
      assert.equal(report.assessment, "blocked");
      assert.deepStrictEqual(report.conflicts, []);
      assert.deepStrictEqual(report.migrationCollisions, [[a, b]]);
      assert.equal((yield* rehearse({ cwd, t4: base, upstream })).assessment, "owner-review");
    }),
  );
  it.effect(
    "compares all candidate changes against stable and only recognizes modified translations",
    () =>
      Effect.gen(function* () {
        const { cwd, commit } = yield* fixture();
        const translation = "apps/web/src/i18n/translations/en.json";
        const auth = "apps/server/src/auth.ts";
        const stable = yield* commit({ [translation]: "{}" });
        const t4 = yield* commit({ [auth]: "sensitive" }, stable);
        const upstream = yield* commit({ [translation]: '{"key":"Hello"}' }, stable);
        assert.equal((yield* rehearse({ cwd, t4, upstream: t4 })).assessment, "unchanged");
        assert.equal((yield* rehearse({ cwd, t4, upstream })).assessment, "translation-only");
        const report = yield* rehearse({ cwd, t4, upstream, stable });
        assert.equal(report.assessment, "owner-review");
        assert.equal(report.changedPaths, 2);
        assert.deepStrictEqual(report.changes.server, [auth]);
        assert.deepStrictEqual(report.changes.translations, [translation]);
        const added = yield* commit({ ["apps/mobile/src/i18n/translations/de.json"]: "{}" }, t4);
        assert.equal((yield* rehearse({ cwd, t4, upstream: added })).assessment, "owner-review");
        const failure = yield* Effect.flip(
          rehearse({ cwd, t4, upstream: "refs/remotes/missing/main" }),
        );
        assert.match(failure.message, /rev-parse failed/);
      }),
  );

  it.effect(
    "stages a clean patch that reproduces the exact tree, keeping every release gated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const output = yield* fs.makeTempDirectoryScoped();
        const { git, cwd, commit } = yield* fixture();
        const stable = yield* commit({ base: "base" });
        const t4 = yield* commit({ fork: "fork" }, stable);
        const upstream = yield* commit({ "upstream file": "incoming\0binary" }, stable);
        const input = { cwd, stable, t4, upstream, output, fetch: false };
        const objects = yield* git("count-objects", "-v");
        const staged = yield* stageUpstream(input);
        const status = yield* readStatus(yield* fs.readFileString(staged.latest));
        assert.equal(status.status, "staged");
        assert.include(status.required, "owner-approval");
        assert.isString(status.patch);
        assert.equal(yield* git("count-objects", "-v"), objects);
        assert.equal(yield* git("for-each-ref"), "");
        yield* git("read-tree", t4);
        yield* git("apply", "--cached", path.join(output, status.patch!));
        assert.equal(yield* git("write-tree"), staged.report.tree);
        const skipped = yield* stageUpstream({ ...input, upstream: stable });
        assert.equal(skipped.status, "already-included");
        assert.isNull(skipped.patch);
        yield* Effect.flip(stageUpstream({ ...input, stable: upstream }));
        const failed = yield* readStatus(yield* fs.readFileString(staged.latest));
        assert.equal(failed.status, "failed");
        assert.isNull(failed.patch);
      }),
  );
  it.effect(
    "publishes no patch for blocked candidates, retries after recovery and rejects checkout output",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const output = yield* fs.makeTempDirectoryScoped();
        const { cwd, commit } = yield* fixture();
        const locale = "apps/web/src/i18n/translations/en.json";
        const stable = yield* commit({ [locale]: "base" });
        const t4 = yield* commit({ [locale]: "fork" }, stable);
        const upstream = yield* commit({ [locale]: "incoming" }, stable);
        const input = { cwd, stable, t4, upstream, output, fetch: false };
        const run = yield* stageUpstream(input);
        assert.equal(run.status, "blocked");
        assert.deepStrictEqual(yield* fs.readDirectory(output), ["latest.json"]);
        const recovered = yield* stageUpstream({ ...input, t4: stable });
        assert.equal(recovered.status, "staged");
        assert.equal(recovered.report.assessment, "translation-only");
        const status = yield* readStatus(yield* fs.readFileString(run.latest));
        assert.include(status.required, "owner-approval");
        const invalid = yield* Effect.flip(stageUpstream({ ...input, output: cwd }));
        assert.match(invalid.message, /outside the checkout/);
      }),
  );

  it.effect(
    "pins the advertised HTTPS head, skips unchanged fetches and rejects unexpected refs",
    () =>
      Effect.gen(function* () {
        const cached = "a".repeat(40);
        const next = "b".repeat(40);
        const calls: string[][] = [];
        const simulate = (stdout: string) =>
          fetchMain("isolated-repo", cached, (dir, args, protocol) => {
            assert.equal(dir, "isolated-repo");
            if (args.includes("ls-remote") || args.includes("fetch")) {
              assert.equal(protocol, "https");
              assert.include(args, "https://github.com/pingdotgg/t3code.git");
            }
            calls.push([...args]);
            return Effect.succeed({ stdout, code: ChildProcessSpawner.ExitCode(0) });
          });
        assert.equal(yield* simulate(`${cached}\trefs/heads/main\n`), cached);
        assert.equal(calls.length, 1);
        yield* Effect.flip(simulate(`${next}\trefs/heads/other\n`));
        assert.equal(calls.length, 2);
        assert.equal(yield* simulate(`${next}\trefs/heads/main\n`), next);
        assert.include(calls[3]!, "--no-write-fetch-head");
        assert.include(calls[3]!, `--negotiation-tip=${cached}`);
        assert.equal(calls[3]!.at(-1), next);
        assert.deepStrictEqual(calls[4], ["merge-base", "--is-ancestor", cached, next]);
      }),
  );

  it.effect(
    "proposes only complete resolutions, keeps other hunks and the source index intact",
    () =>
      Effect.gen(function* () {
        const { cwd, git, commit } = yield* fixture();
        const brand = "apps/web/src/Brand.tsx";
        const auth = "apps/server/src/auth.ts";
        const base = yield* commit({ [brand]: "const title = 'T3 Code';\n", [auth]: "old\n" });
        const upstream = yield* commit(
          { [brand]: "const title = 'New T3 Code';\n", [auth]: "upstream\n" },
          base,
        );
        const t4 = yield* commit({ [brand]: "const title = 'T4';\n", [auth]: "fork\n" }, base);
        const options = { cwd, t4, upstream, resolve: true };
        const index = yield* git("ls-files", "--stage");
        const objects = yield* git("count-objects", "-v");
        const report = yield* rehearse(options);
        assert.equal(report.assessment, "blocked");
        assert.deepStrictEqual(report.resolved, [brand]);
        assert.deepStrictEqual(report.conflicts, [auth]);
        const patch = yield* resolvedPatch(options);
        assert.include(patch, "+const title = 'New T4';");
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const output = yield* fs.makeTempDirectoryScoped();
        const stage = yield* stageUpstream({ ...options, fetch: false, stable: base, output });
        assert.equal(stage.status, "blocked");
        assert.isNull(stage.patch);
        assert.isString(stage.reviewPatch);
        assert.equal(yield* fs.readFileString(path.join(output, stage.reviewPatch!)), patch);
        assert.notInclude(patch, auth);
        assert.notInclude(patch, "<<<<<<<");
        assert.equal(yield* git("ls-files", "--stage"), index);
        assert.equal(yield* git("count-objects", "-v"), objects);
        const clean = yield* commit({ [brand]: "const title = 'T4';\n" }, base);
        const proposed = yield* rehearse({ ...options, t4: clean });
        assert.equal(proposed.assessment, "owner-review");
        assert.equal(
          (yield* rehearse({ ...options, t4: clean, resolve: false })).assessment,
          "blocked",
        );
      }),
  );
});

it("combines generated message keys and retains a translation over an English seed", () => {
  const catalog = (rows: string[]) => "{\n" + rows.map((row) => "  " + row).join(",\n") + "\n}\n";
  const a = '"aaaaaaaaaaaaaaaa": "Old"';
  const b = '"bbbbbbbbbbbbbbbb": "New"';
  const translated = '"bbbbbbbbbbbbbbbb": "Neu"';
  const fork = '"cccccccccccccccc": ["Hello ", ["name"]]';
  const base = catalog([a]);
  const upstream = catalog([translated]);
  const t4 = catalog([a, b, fork]);
  assert.equal(mergeCatalog(base, upstream, t4, t4), catalog([translated, fork]));
  assert.isUndefined(mergeCatalog(base, upstream, t4));
  assert.isUndefined(mergeCatalog(base, upstream, t4.replace("Old", "Changed"), t4));
  assert.isUndefined(mergeCatalog(base, upstream, catalog([a, a, b])));
});

it("keeps upstream dependency upgrades, refusing competing versions and script edits", () => {
  const base = '{\n  "dependencies": {\n    "shared": "1"\n  }\n}\n';
  const upstream = base.replace('"1"', '"2"');
  const t4 = base.replace('"1"', '"1",\n    "fork": "1"');
  assert.equal(mergeManifest(base, upstream, t4), t4.replace('"shared": "1"', '"shared": "2"'));
  assert.isUndefined(mergeManifest(base, t4, t4.replace('"fork": "1"', '"fork": "2"')));
  assert.isUndefined(mergeManifest(base, upstream, base.replace("dependencies", "scripts")));
});

it("leaves ambiguous or partially recognized code in conflict", () => {
  const conflict = (upstream: string, base: string, t4: string) =>
    `<<<<<<< abc\n${upstream}||||||| bcd\n${base}=======\n${t4}>>>>>>> def\n`;
  const brand = conflict("new\n", "T3 Code\n", "T4\n");
  assert.isUndefined(mergeCode("example.ts", brand + conflict("new\n", "old\n", "fork\n")));
  const path = "apps/web/src/components/settings/SettingsSidebarNav.tsx";
  const icons = conflict("  PlugIcon,\n", "", "  BuildingIcon,\n");
  assert.equal(mergeCode(path, icons), "  PlugIcon,\n  BuildingIcon,\n");
  assert.isUndefined(mergeCode("unknown.tsx", icons));
  assert.isUndefined(
    mergeCode(path, conflict("  PlugIcon,\n", "  Original,\n", "  BuildingIcon,\n")),
  );
});

it("keeps bot metadata on new threads alongside upstream group fields", () => {
  const conflict = (a: string, b: string) =>
    `<<<<<<< abc\n${a}||||||| bcd\n=======\n${b}>>>>>>> def\n`;
  const file = "packages/client-runtime/src/operations/commands.ts";
  const group =
    "    /** The group the new thread starts in. */\n    readonly group?: ThreadGroup;\n  };\n";
  const bot = "    readonly bot?: OrchestrationV2ThreadBot;\n";
  assert.equal(mergeCode(file, conflict(group, bot)), bot + group);
  assert.isUndefined(mergeCode(file, conflict(group, bot + "other\n")));
  const schema = "packages/contracts/src/orchestrationV2.ts";
  const groupField = "  group: Schema.optional(ThreadGroup),\n";
  const botField = "  bot: Schema.optional(OrchestrationV2ThreadBot),\n";
  assert.equal(mergeCode(schema, conflict(groupField, botField)), groupField + botField);
  assert.isUndefined(mergeCode(schema, conflict(botField + groupField, botField)));
  const search = "apps/server/src/orchestration-v2/ThreadSearch.ts";
  const condition = "  searchableThreadCondition,\n";
  assert.equal(
    mergeCode(search, conflict("  plainSearchText,\n" + condition, condition)),
    "  plainSearchText,\n" + condition,
  );
});

it("requires review for translation keys, markup and substitutions", () => {
  const source = '{"0123456789abcdef":"Hello"}';
  for (const value of [
    '{"0123456789abcdef":"Hi","key":"new"}',
    '{"0123456789abcdef":"<a>"}',
    '{"0123456789abcdef":["Hi",["name"]]}',
    '{"0123456789abcdef":"{new}"}',
    "not json",
  ])
    assert.isFalse(translationCorrection(source, value));
});

it.layer(NodeServices.layer)("local T4 release channel", (it) => {
  it.effect("replays the exact pending review, stages later changes and never publishes it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { cwd, commit, git } = yield* fixture();
      const output = yield* fs.makeTempDirectoryScoped();
      const channel = yield* fs.makeTempDirectoryScoped();
      const base = yield* commit({ app: "base" });
      const t4 = yield* commit({ app: "T4" }, base);
      const first = yield* commit({ app: "T3" }, base);
      const upstream = yield* commit({ update: "new" }, first);
      const reviewed = yield* commit({ app: "combined" }, t4);
      const tree = yield* git("rev-parse", reviewed + "^{tree}");
      const patch = path.join(output, "full-" + tree + ".patch");
      yield* git("diff", "--output=" + patch, t4, tree);
      const review = path.join(output, "report.json");
      yield* fs.writeFileString(
        review,
        yield* encodePolicy({ t4, tree, upstream: first, conflicts: [], migrationCollisions: [] }),
      );
      const input = { cwd, output, t4, stable: t4, upstream, fetch: false, review, channel };
      const staged = yield* stageUpstream(input);
      assert.equal(staged.release, "blocked");
      assert.equal(staged.report.assessment, "owner-review");
      assert.equal(
        staged.report.tree,
        yield* git("rev-parse", (yield* commit({ update: "new" }, reviewed)) + "^{tree}"),
      );
      assert.isFalse(yield* fs.exists(path.join(channel, "releases")));
      yield* Effect.flip(stageUpstream({ ...input, t4: reviewed }));
      yield* git("diff", "--output=" + patch, t4, upstream);
      const failed = yield* Effect.flip(stageUpstream(input));
      assert.match(failed.message, /pinned tree/);
    }),
  );

  it.effect.each(["translation", "auth"])(
    "verifies the exact tested bundle and publishes once for %s",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const channel = yield* fs.makeTempDirectoryScoped();
        const output = yield* fs.makeTempDirectoryScoped();
        const { cwd, commit } = yield* fixture();
        const file = "apps/web/src/i18n/translations/fr.json";
        const stable = yield* commit({ [file]: '{"0123456789abcdef":"Salut"}' });
        const upstream = yield* commit(
          {
            [file]: '{"0123456789abcdef":"Bonjour"}',
            ...(kind === "auth" ? { "apps/server/src/auth/example.ts": "sensitive" } : {}),
          },
          stable,
        );
        const input = { cwd, stable, t4: stable, upstream, channel, output, fetch: false };
        const verifier = NodeCrypto.generateKeyPairSync("ed25519");
        const owner = NodeCrypto.generateKeyPairSync("ed25519");
        const key = (pair: typeof verifier) =>
          pair.publicKey.export({ format: "der", type: "spki" }).toString("hex");
        const policy = yield* encodePolicy({
          stable,
          owner: key(owner),
          verifier: key(verifier),
          automatic: [file],
        });
        yield* fs.writeFileString(path.join(channel, "policy.json"), policy);
        const staged = yield* stageUpstream(input);
        assert.equal(staged.release, "awaiting-checks");
        const dir = path.join(channel, "verified", staged.report.tree);
        yield* fs.makeDirectory(dir, { recursive: true });
        const data = "synthetic release";
        const digest = NodeCrypto.createHash("sha256").update(data).digest("hex");
        const body = statement(staged.report, digest);
        const signature = NodeCrypto.sign(
          null,
          Buffer.from("verified\n" + body),
          verifier.privateKey,
        ).toString("hex");
        const checks = path.join(dir, "checks.sig");
        yield* fs.writeFileString(checks, signature);
        yield* fs.writeFileString(path.join(dir, "bundle"), "tampered");
        const failed = yield* Effect.flip(stageUpstream(input));
        assert.match(failed.message, /signature/);
        yield* fs.writeFileString(path.join(dir, "bundle"), data);
        if (kind === "auth") {
          assert.equal((yield* stageUpstream(input)).release, "owner-review");
          yield* fs.makeDirectory(path.join(channel, "approvals"));
          const approval = path.join(channel, "approvals", digest + ".sig");
          yield* fs.writeFileString(
            approval,
            NodeCrypto.sign(
              null,
              Buffer.from("approved\n" + body + "changed"),
              owner.privateKey,
            ).toString("hex"),
          );
          yield* Effect.flip(stageUpstream(input));
          yield* fs.writeFileString(
            approval,
            NodeCrypto.sign(null, Buffer.from("approved\n" + body), owner.privateKey).toString(
              "hex",
            ),
          );
          yield* fs.remove(checks);
          assert.equal((yield* stageUpstream(input)).release, "awaiting-checks");
          yield* fs.writeFileString(checks, signature);
        }
        const paused = path.join(channel, "paused");
        yield* fs.writeFileString(paused, "");
        assert.equal((yield* stageUpstream(input)).release, "paused");
        const release = path.join(channel, "releases", stable);
        assert.isFalse(yield* fs.exists(release));
        yield* fs.remove(paused);
        assert.equal((yield* stageUpstream(input)).release, "published");
        assert.equal(yield* fs.readFileString(path.join(release, "bundle")), data);
        assert.equal((yield* stageUpstream(input)).release, "baseline-used");
      }),
  );
});
