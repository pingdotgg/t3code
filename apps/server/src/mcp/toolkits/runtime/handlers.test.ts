import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RuntimeService from "../../../projectRuntimes/RuntimeService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as RuntimeHandlers from "./handlers.ts";
import { RuntimeToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:runtime-tools");
const threadId = ThreadId.make("thread:runtime-tools");
const projectId = ProjectId.make("project:runtime-tools");

type Caller =
  | { readonly kind: "read-only client" }
  | { readonly kind: "thread"; readonly runtimeMode: RuntimeMode };

const layerFor = (caller: Caller, checks: Array<ProjectId>) =>
  McpToolAccess.HandlersLayer.layer(RuntimeHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:runtime-tools",
          ...(caller.kind === "thread"
            ? {
                thread: {
                  threadId,
                  providerSessionId: "provider:runtime-tools",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
              }
            : {
                thread: undefined,
                client: { sessionId: "session", label: "Reader", access: "read-only" as const },
              }),
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed(
              liveThreadShell(threadId, {
                runtimeMode: caller.kind === "thread" ? caller.runtimeMode : "full-access",
              }),
            ),
        }),
        Layer.mock(RuntimeService.RuntimeService)({
          getProjectRuntime: () =>
            Effect.succeed({ resolution: { kind: "host", source: "chosen" }, state: undefined }),
          check: (id) =>
            Effect.sync(() => {
              checks.push(id);
              return {
                projectId: id,
                runtimeId: "dev",
                state: "running",
                source: "chosen",
                since: "2026-01-01T00:00:00.000Z",
              } as const;
            }),
        }),
      ),
    ),
  );

const read = (checkPaths: boolean | undefined) =>
  Effect.gen(function* () {
    const toolkit = yield* RuntimeToolkit;
    const result = yield* toolkit
      .handle("t3_runtime_read", {
        projectId,
        ...(checkPaths === undefined ? {} : { checkPaths }),
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    return result.at(-1)?.result;
  });

it.effect("t3_runtime_read checks paths only for callers allowed to change the environment", () =>
  Effect.gen(function* () {
    const denied: ReadonlyArray<Caller> = [
      { kind: "read-only client" },
      { kind: "thread", runtimeMode: "approval-required" },
    ];
    for (const caller of denied) {
      const checks: Array<ProjectId> = [];
      yield* Effect.gen(function* () {
        expect(yield* read(true)).toMatchObject({ code: "capability_denied" });
        expect(yield* read(undefined)).toEqual({ runtimeId: null });
      }).pipe(Effect.provide(layerFor(caller, checks)));
      expect(checks).toEqual([]);
    }

    const checks: Array<ProjectId> = [];
    yield* Effect.gen(function* () {
      expect(yield* read(true)).toMatchObject({ runtimeId: "dev", state: "running" });
    }).pipe(Effect.provide(layerFor({ kind: "thread", runtimeMode: "full-access" }, checks)));
    expect(checks).toEqual([projectId]);
  }),
);
