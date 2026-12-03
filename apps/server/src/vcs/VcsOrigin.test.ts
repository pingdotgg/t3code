import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsOrigin from "./VcsOrigin.ts";
import * as VcsProcess from "./VcsProcess.ts";

const layer = VcsOrigin.layer.pipe(
  Layer.provideMerge(
    GitVcsDriver.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vcs-origin-" })),
      Layer.provideMerge(VcsProcess.layer),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({ operation: "test.git", cwd, args, timeoutMs: 10_000 });
    return result.stdout.trim();
  });

const tempDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-origin-" });
});

const HOSTED = "https://git.example.test/owner/app.git";

describe("parseWorkTreeLocation", () => {
  it("tells the work tree root from a folder inside it", () => {
    assert.deepStrictEqual(VcsOrigin.parseWorkTreeLocation("/repo\n\n"), {
      root: "/repo",
      isRoot: true,
    });
    assert.deepStrictEqual(VcsOrigin.parseWorkTreeLocation("/repo\nsub/dir/\n"), {
      root: "/repo",
      isRoot: false,
    });
    assert.strictEqual(VcsOrigin.parseWorkTreeLocation(""), null);
  });
});

describe("parseRemoteHeadBranch", () => {
  it("reads the branch HEAD names, and nothing for an empty repository", () => {
    assert.strictEqual(
      VcsOrigin.parseRemoteHeadBranch("ref: refs/heads/main\tHEAD\nabc123\tHEAD\n"),
      "main",
    );
    assert.strictEqual(VcsOrigin.parseRemoteHeadBranch(""), null);
  });
});

it.layer(layer, { excludeTestServices: true })("VcsOrigin", (it) => {
  it.effect("starts a repository in a plain folder, then points origin elsewhere", () =>
    Effect.gen(function* () {
      const origin = yield* VcsOrigin.VcsOrigin;
      const cwd = yield* tempDirectory;

      assert.deepStrictEqual(yield* origin.read({ cwd }), {
        repositoryRoot: null,
        isRepositoryRoot: false,
        url: null,
      });

      assert.deepStrictEqual(yield* origin.set({ cwd, url: HOSTED }), {
        createdRepository: true,
      });
      const first = yield* origin.read({ cwd });
      assert.strictEqual(first.isRepositoryRoot, true);
      assert.strictEqual(first.url, HOSTED);

      const moved = "git@git.example.test:someone/app.git";
      assert.deepStrictEqual(yield* origin.set({ cwd, url: ` ${moved} ` }), {
        createdRepository: false,
      });
      assert.strictEqual((yield* origin.read({ cwd })).url, moved);
      assert.strictEqual(yield* git(cwd, ["remote"]), "origin");

      // A login stays configured but is not read back, and saving the address as read keeps it.
      const withLogin = "https://me:secret@git.example.test/owner/app.git";
      yield* git(cwd, ["remote", "set-url", "origin", withLogin]);
      assert.strictEqual((yield* origin.read({ cwd })).url, HOSTED);
      yield* origin.set({ cwd, url: HOSTED });
      assert.strictEqual(yield* git(cwd, ["config", "--get", "remote.origin.url"]), withLogin);
    }),
  );

  it.effect("leaves a repository the folder is only inside alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const origin = yield* VcsOrigin.VcsOrigin;
      const root = yield* tempDirectory;
      yield* git(root, ["init", "--quiet"]);
      yield* git(root, ["remote", "add", "origin", HOSTED]);
      const cwd = `${root}/packages/app`;
      yield* fs.makeDirectory(cwd, { recursive: true });

      const read = yield* origin.read({ cwd });
      assert.strictEqual(read.isRepositoryRoot, false);
      assert.strictEqual(read.url, null);
      assert.ok(read.repositoryRoot);

      const error = yield* Effect.flip(
        origin.set({ cwd, url: "https://git.example.test/other/app.git" }),
      );
      assert.include(error.detail, "inside the Git repository");
      assert.strictEqual(yield* git(root, ["config", "--get", "remote.origin.url"]), HOSTED);
    }),
  );

  it.effect("refuses an address that names no host", () =>
    Effect.gen(function* () {
      const origin = yield* VcsOrigin.VcsOrigin;
      const cwd = yield* tempDirectory;
      const error = yield* Effect.flip(origin.set({ cwd, url: "/some/local/path" }));
      assert.include(error.detail, "address of a repository");
      assert.strictEqual((yield* origin.read({ cwd })).repositoryRoot, null);
      assert.deepStrictEqual(yield* origin.test({ cwd, url: "-oProxyCommand=x:a/b" }), {
        failure: "invalid-address",
        defaultBranch: null,
      });
    }),
  );

  it.effect("tests an address with the folder's own Git settings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const origin = yield* VcsOrigin.VcsOrigin;
      const root = yield* tempDirectory;
      const source = `${root}/source`;
      yield* fs.makeDirectory(source);
      yield* git(source, ["init", "--quiet", "--initial-branch=trunk"]);
      yield* fs.writeFileString(`${source}/README.md`, "hello\n");
      yield* git(source, ["add", "README.md"]);
      yield* git(source, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--quiet",
        "-m",
        "First",
      ]);
      yield* git(root, ["clone", "--quiet", "--bare", source, `${root}/served.git`]);

      // The project maps the hosted address to the bare copy, as a credential or proxy setting
      // in its config would apply to the real host.
      const cwd = `${root}/project`;
      yield* fs.makeDirectory(cwd);
      yield* git(cwd, ["init", "--quiet"]);
      yield* git(cwd, ["config", `url.${root}/served.git.insteadOf`, HOSTED]);
      yield* git(cwd, ["config", `url.${root}/missing.git.insteadOf`, `${HOSTED}-missing`]);

      assert.deepStrictEqual(yield* origin.test({ cwd, url: HOSTED }), {
        failure: null,
        defaultBranch: "trunk",
      });
      assert.deepStrictEqual(yield* origin.test({ cwd, url: `${HOSTED}-missing` }), {
        failure: "not-found",
        defaultBranch: null,
      });
    }),
  );
});
