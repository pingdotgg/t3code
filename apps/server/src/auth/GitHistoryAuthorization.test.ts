import { expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  GIT_HISTORY_METHODS,
  GitHistoryRpcGroup,
  RpcScopeAuthorization,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as RpcAuthorization from "./RpcAuthorization.ts";

const group = GitHistoryRpcGroup.middleware(RpcScopeAuthorization);
const handlers = group.toLayer({
  "git.history.repository": () =>
    Effect.succeed({
      root: "/repo",
      head: null,
      branch: null,
      shallow: false,
      refs: [],
      remotes: [],
      truncated: false,
    }),
  "git.history.log": () => Effect.succeed({ commits: [], nextOffset: null }),
  "git.history.detail": () => Effect.die("not called"),
  "git.history.diff": () => Effect.succeed({ patch: "", truncated: false }),
  "git.history.fileContents": () =>
    Effect.succeed({ oldContents: "", newContents: "", isBinary: false, truncated: false }),
  "git.history.workingTree": () =>
    Effect.succeed({
      changes: [],
      unversioned: [],
      conflict: null,
      stashes: [],
      headMessage: null,
      truncated: false,
    }),
  "git.history.stashFiles": () => Effect.succeed({ files: [], patch: "", truncated: false }),
  "git.history.fetch": () => Effect.succeed([]),
  "git.history.mutate": () =>
    Effect.succeed({ status: "ok" as const, message: null, consoleEntries: [] }),
  "git.history.generateCommitMessage": () =>
    Effect.succeed({ subject: "feat: test", body: "", message: "feat: test" }),
});

it.effect(
  "guards read endpoints with filesystem:read, mutations with source-control:write, and AI commit generation with both filesystem:read and orchestration:operate",
  () =>
    Effect.gen(function* () {
      const reader = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(Layer.merge(handlers, RpcAuthorization.layer([AuthFilesystemReadScope]))),
      );
      expect((yield* reader[GIT_HISTORY_METHODS.repository]({ cwd: "/repo" })).root).toBe("/repo");
      expect(
        (yield* reader[GIT_HISTORY_METHODS.fileContents]({
          cwd: "/repo",
          workingTree: true,
          path: "a.ts",
        })).isBinary,
      ).toBe(false);
      expect((yield* reader[GIT_HISTORY_METHODS.workingTree]({ cwd: "/repo" })).changes).toEqual(
        [],
      );
      expect(
        (yield* reader[GIT_HISTORY_METHODS.stashFiles]({ cwd: "/repo", stashRef: "stash@{0}" }))
          .files,
      ).toEqual([]);
      expect(
        yield* reader[GIT_HISTORY_METHODS.fetch]({ cwd: "/repo" }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSourceControlWriteScope });
      expect(
        yield* reader[GIT_HISTORY_METHODS.mutate]({
          cwd: "/repo",
          action: { kind: "checkout", ref: "main" },
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthSourceControlWriteScope });
      expect(
        yield* reader[GIT_HISTORY_METHODS.generateCommitMessage]({
          cwd: "/repo",
          paths: ["a.ts"],
        }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthOrchestrationOperateScope });

      const writer = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(handlers, RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      );
      expect(yield* writer[GIT_HISTORY_METHODS.fetch]({ cwd: "/repo" })).toEqual([]);
      expect(
        (yield* writer[GIT_HISTORY_METHODS.mutate]({
          cwd: "/repo",
          action: { kind: "checkout", ref: "main" },
        })).status,
      ).toBe("ok");
      expect(
        yield* writer[GIT_HISTORY_METHODS.repository]({ cwd: "/repo" }).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });

      const operator = yield* RpcTest.makeClient(group).pipe(
        Effect.provide(
          Layer.merge(
            handlers,
            RpcAuthorization.layer([AuthFilesystemReadScope, AuthOrchestrationOperateScope]),
          ),
        ),
      );
      expect(
        (yield* operator[GIT_HISTORY_METHODS.generateCommitMessage]({
          cwd: "/repo",
          paths: ["a.ts"],
        })).subject,
      ).toBe("feat: test");
    }),
);
