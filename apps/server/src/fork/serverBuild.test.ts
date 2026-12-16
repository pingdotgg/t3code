/* oxlint-disable effecttsgo/node-builtin-import -- the test lays out .git folders as git leaves them. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import { checkoutHead, serverBuild, serverBuildOf } from "./serverBuild.ts";

const HEAD = "1111111111111111111111111111111111111111";
const OTHER = "2222222222222222222222222222222222222222";

const scratch: Array<string> = [];
const folder = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "server-build-"));
  scratch.push(dir);
  return dir;
};
const write = (at: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
  NodeFS.writeFileSync(at, text);
};
afterEach(() => {
  for (const dir of scratch.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("the build a server says it runs", () => {
  it("is what the build stamped", () => {
    const zone = { kind: "zone", commit: HEAD, builtAt: "2026-12-13T01:02:03Z" } as const;
    expect(serverBuildOf(zone, folder())).toEqual(zone);
    const desk = { kind: "desk", commit: null, builtAt: "2026-12-13T01:02:03Z" } as const;
    expect(serverBuildOf(desk, folder())).toEqual(desk);
  });

  it("is a dev build where the stamp can't be read", () => {
    expect(serverBuildOf({ kind: "nightly" }, folder())).toEqual({
      kind: "dev",
      commit: null,
      builtAt: null,
    });
  });

  it("run from source, names the checkout's HEAD", () => {
    const root = folder();
    write(NodePath.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    write(NodePath.join(root, ".git/refs/heads/main"), `${HEAD}\n`);
    const source = NodePath.join(root, "apps/server/src/fork");
    NodeFS.mkdirSync(source, { recursive: true });
    expect(serverBuildOf({ kind: "dev", commit: null, builtAt: null }, source)).toEqual({
      kind: "dev",
      commit: HEAD,
      builtAt: null,
    });
  });

  it("built as dev, never reads the checkout it happens to sit in", () => {
    const root = folder();
    write(NodePath.join(root, ".git/HEAD"), `${HEAD}\n`);
    const built = { kind: "dev", commit: null, builtAt: "2026-12-13T01:02:03Z" } as const;
    expect(serverBuildOf(built, root)).toEqual(built);
  });
});

describe("a checkout's HEAD", () => {
  it("is null outside a checkout", () => {
    expect(checkoutHead(folder())).toBeNull();
  });

  it("reads a detached HEAD", () => {
    const root = folder();
    write(NodePath.join(root, ".git/HEAD"), `${HEAD}\n`);
    expect(checkoutHead(root)).toBe(HEAD);
  });

  it("reads a branch from packed-refs", () => {
    const root = folder();
    write(NodePath.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    write(
      NodePath.join(root, ".git/packed-refs"),
      `# pack-refs with: peeled fully-peeled sorted\n${OTHER} refs/heads/other\n${HEAD} refs/heads/main\n`,
    );
    expect(checkoutHead(root)).toBe(HEAD);
  });

  it("reads a worktree's HEAD through its gitdir and the common folder", () => {
    const main = folder();
    const tree = folder();
    const gitDir = NodePath.join(main, ".git/worktrees/tree");
    write(NodePath.join(tree, ".git"), `gitdir: ${gitDir}\n`);
    write(NodePath.join(gitDir, "HEAD"), "ref: refs/heads/feature\n");
    write(NodePath.join(gitDir, "commondir"), "../..\n");
    write(NodePath.join(main, ".git/refs/heads/feature"), `${HEAD}\n`);
    expect(checkoutHead(tree)).toBe(HEAD);
  });

  it("is null for a branch with no commit yet", () => {
    const root = folder();
    write(NodePath.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    expect(checkoutHead(root)).toBeNull();
  });
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("the descriptor", (it) => {
  it.effect("says which build this server runs: from source, a dev build of HEAD", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "server-build-test-" });
      const descriptor = yield* Effect.gen(function* () {
        const environment = yield* ServerEnvironment.ServerEnvironment;
        return yield* environment.getDescriptor;
      }).pipe(
        Effect.provide(
          ServerEnvironment.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
          ),
        ),
      );
      expect(descriptor.build).toEqual(serverBuild());
      expect(descriptor.build?.kind).toBe("dev");
      // From source: the HEAD of the checkout it runs in, none in a tree git archive made (the Ultra gate's).
      expect(descriptor.build?.commit).toBe(checkoutHead(import.meta.dirname));
    }),
  );
});
