import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { ThreadToolSessionConnector } from "./thread.ts";

it.effect("lists host projects and binds confirmed removal to the inspected checkout", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worktree-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3773,
      }),
    });
    const projects = [
      { id: "first", title: "First", workspaceRoot: path.join(baseDir, "first") },
      { id: "second", title: "Second", workspaceRoot: path.join(baseDir, "second") },
    ];
    const checkout = {
      path: path.join(baseDir, "my checkout"),
      head: "a".repeat(40),
      branch: "docs",
      upstream: "origin/docs",
      merged: null,
      dirty: false,
      main: false,
      locked: false,
      prunable: false,
      threadCount: 0,
      blockedReason: null,
    };
    const repository = path.join(baseDir, "second", "repo");
    const target = { projectId: "second", cwd: repository, baseBranch: "origin/main" };
    const inventory = { cwd: repository, baseBranch: "origin/main", worktrees: [checkout] };
    const removals: Array<Readonly<Record<string, unknown>>> = [];
    const call: McpToolSession["call"] = (tool, args) => {
      if (tool === "t3_project_list") {
        const cursor = Number(args.cursor);
        return Effect.succeed({
          structuredContent: {
            projects: projects.slice(cursor, cursor + 1),
            nextCursor: cursor === 0 ? 1 : null,
          },
        });
      }
      if (tool === "t3_worktree_inventory") {
        expect(args).toEqual(target);
        return Effect.succeed({ structuredContent: inventory });
      }
      if (tool === "t3_worktree_remove") {
        removals.push(args);
        return Effect.succeed({
          structuredContent: { path: checkout.path, branch: checkout.branch },
        });
      }
      return Effect.die("Unexpected MCP call");
    };
    const run = (...args: ReadonlyArray<string>) =>
      runCliWith([...args, "--base-dir", baseDir, "--json"]).pipe(
        Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call })),
      );
    const flags = ["--project", "second", "--cwd", repository, "--base-branch", "origin/main"];
    const remove = (...args: ReadonlyArray<string>) =>
      run("worktree", "remove", checkout.path, ...flags, ...args);
    yield* run("project", "list");
    expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual(projects);
    yield* run("worktree", "list", ...flags);
    expect(JSON.parse(String((yield* TestConsole.logLines).at(-1)))).toEqual(inventory);
    expect(String(yield* Effect.flip(remove()))).toContain("--yes");
    expect(String(yield* Effect.flip(remove("--yes")))).toContain("--allow-unmerged");
    yield* Effect.flip(run("worktree", "remove", baseDir, ...flags, "--yes", "--allow-unmerged"));
    expect(removals).toHaveLength(0);
    yield* remove("--yes", "--allow-unmerged");
    expect(removals).toEqual([
      {
        ...target,
        path: checkout.path,
        expectedBranch: checkout.branch,
        expectedHead: checkout.head,
        confirm: true,
        allowUnmerged: true,
      },
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);
