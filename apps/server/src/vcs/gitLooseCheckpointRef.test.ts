import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { makeLooseCheckpointRefs } from "./gitLooseCheckpointRef.ts";

const REF = "refs/t3/checkpoints/scope/turn/1";

const layer = VcsProcess.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-loose-ref-config-" })),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
);

const makeRepository = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-loose-ref-" });
  const cwd = `${root}/repo`;
  const git = (...args: ReadonlyArray<string>) =>
    vcsProcess
      .run({
        operation: "looseCheckpointRef.test",
        command: "git",
        cwd: root,
        args: ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* fileSystem.makeDirectory(cwd);
  yield* fileSystem.writeFileString(`${cwd}/file.txt`, "hello\n");
  yield* git("init");
  yield* git("add", "-A");
  yield* git("commit", "-m", "init");
  yield* git("update-ref", REF, "HEAD");
  const commit = yield* git("rev-parse", "HEAD");
  const refs = yield* makeLooseCheckpointRefs;
  yield* refs.start;
  return { fileSystem, root, cwd, git, commit, refs };
});

it.effect("reads a loose checkpoint from a checkout and its linked worktree", () =>
  Effect.gen(function* () {
    const { root, cwd, git, commit, refs } = yield* makeRepository;
    yield* git("worktree", "add", `${root}/linked`);
    // Settings people commonly have, which must not send every lookup back to Git.
    yield* git("config", "credential.https://github.com.helper", "!gh auth git-credential");
    yield* git("config", "filter.lfs.required", "true");

    assert.strictEqual(yield* refs.resolve(cwd, REF), commit);
    assert.strictEqual(yield* refs.resolve(`${root}/linked`, REF), commit);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("leaves a checkpoint it cannot verify to Git", () =>
  Effect.gen(function* () {
    const { fileSystem, cwd, git, commit, refs } = yield* makeRepository;
    const refFile = `${cwd}/.git/${REF}`;
    const objectFile = `${cwd}/.git/objects/${commit.slice(0, 2)}/${commit.slice(2)}`;

    for (const oid of ["1".repeat(40), yield* git("rev-parse", "HEAD:file.txt")]) {
      yield* fileSystem.writeFileString(refFile, `${oid}\n`);
      assert.isNull(yield* refs.resolve(cwd, REF));
    }
    yield* fileSystem.writeFileString(refFile, `${commit}\n`);

    // A repository converted to reftable, with the old ref file left behind.
    const config = yield* fileSystem.readFileString(`${cwd}/.git/config`);
    yield* fileSystem.writeFileString(
      `${cwd}/.git/config`,
      `${config}[extensions]\n\trefStorage = reftable\n`,
    );
    assert.isNull(yield* refs.resolve(cwd, REF));
    yield* fileSystem.writeFileString(`${cwd}/.git/config`, config);

    const head = yield* fileSystem.readFileString(`${cwd}/.git/HEAD`);
    yield* fileSystem.writeFileString(`${cwd}/.git/HEAD`, "");
    assert.isNull(yield* refs.resolve(cwd, REF));
    yield* fileSystem.writeFileString(`${cwd}/.git/HEAD`, head);
    assert.strictEqual(yield* refs.resolve(cwd, REF), commit);

    // What a power loss can leave of a commit that was never flushed.
    yield* fileSystem.remove(objectFile);
    yield* fileSystem.writeFileString(objectFile, "");
    assert.isNull(yield* refs.resolve(cwd, REF));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
