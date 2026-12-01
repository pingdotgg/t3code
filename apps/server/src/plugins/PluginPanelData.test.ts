import {
  AuthFilesystemReadScope,
  MessageId,
  RunId,
  ThreadId,
  type AuthEnvironmentScope,
  type OrchestrationV2Run,
  type PluginManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcessSpawner } from "effect/process";
import { it } from "@effect/vitest";
import { expect, vi } from "vite-plus/test";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PluginCatalog from "./PluginCatalog.ts";
import * as PluginPanelData from "./PluginPanelData.ts";

const input = { pluginId: "sample", panelId: "main", threadId: ThreadId.make("thread:sample") };
const hash = "a".repeat(40);
const stamp = "2026-01-01T00:00:00Z";
const manifest = (data: "git-history" | "github-status" | "thread-execution"): PluginManifest => ({
  id: input.pluginId,
  apiVersion: 1,
  name: "Sample",
  version: "1.0.0",
  contributes: { panels: [{ id: input.panelId, name: "Main", data }] },
});

const thread = { ...liveThreadShell(input.threadId), worktreePath: "/workspace/thread" };
const enabled = (manifests: ReadonlyArray<PluginManifest>) =>
  Layer.mock(PluginCatalog.PluginCatalog)({
    listEnabled: Effect.succeed(manifests),
    enabledSnapshot: () => manifests,
    productTelemetryDisabled: () => false,
    draftSync: {
      save: () => Effect.die("Draft sync is unused in this fixture."),
      subscribe: () => Stream.die("Draft sync is unused in this fixture."),
    },
  });

const runRead = (
  catalog: ReturnType<typeof enabled>,
  threads = Layer.mock(ThreadManagement.ThreadManagementService)({}),
  projects = Layer.mock(ProjectService.ProjectService)({}),
  git = Layer.mock(GitVcsDriver.GitVcsDriver)({}),
  scopes: ReadonlyArray<AuthEnvironmentScope> = [AuthFilesystemReadScope],
) =>
  PluginPanelData.read(input, scopes).pipe(
    Effect.provide(Layer.mergeAll(catalog, threads, projects, git, FetchHttpClient.layer)),
  );

it.effect("rejects a capability lookup before accessing data when the panel is disabled", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(runRead(enabled([])));
    expect(error).toMatchObject({ reason: "unavailable" });
  }),
);

it.effect("requires filesystem read permission before opening Git history", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      runRead(enabled([manifest("git-history")]), undefined, undefined, undefined, []),
    );
    expect(error).toMatchObject({ _tag: "EnvironmentAuthorizationError" });
  }),
);

it.effect("uses the selected thread's Git worktree and returns commit details", () =>
  Effect.gen(function* () {
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === thread.id ? thread : null),
    });
    const projects = Layer.mock(ProjectService.ProjectService)({
      getShell: (id) =>
        Effect.succeed(
          id === thread.projectId
            ? Option.some({
                id,
                title: "Project",
                workspaceRoot: "/workspace/project",
                defaultModelSelection: null,
                scripts: [],
                createdAt: stamp,
                updatedAt: stamp,
              })
            : Option.none(),
        ),
    });
    const execute = vi.fn((command: GitVcsDriver.ExecuteGitInput) =>
      Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout:
          command.args[0] === "rev-parse"
            ? hash + "\n"
            : [hash, "Dev", stamp, "<b>Commit subject</b>", "Commit message\n", ""].join("\0"),
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      }),
    );
    const git = Layer.mock(GitVcsDriver.GitVcsDriver)({ execute });
    const result = yield* runRead(enabled([manifest("git-history")]), threads, projects, git);
    expect(result).toEqual({
      rows: [
        {
          id: hash,
          title: "<b>Commit subject</b>",
          subtitle: `${hash.slice(0, 12)} · Dev · ${stamp}`,
          detail: `${hash}\n\nCommit message`,
        },
      ],
    });
    expect(execute.mock.calls.map(([command]) => command.cwd)).toEqual([
      "/workspace/thread",
      "/workspace/thread",
    ]);
    expect(execute.mock.calls[1]?.[0].args.slice(-2)).toEqual([hash, "--"]);
  }),
);

it.effect("uses the fixed GitHub summary endpoint and returns incidents and components", () =>
  Effect.gen(function* () {
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === thread.id ? thread : null),
    });
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        status: { description: "Degraded performance" },
        components: [{ id: "actions", name: "Actions", status: "degraded_performance" }],
        incidents: [
          {
            id: "delay",
            name: "Actions delays",
            status: "investigating",
            incident_updates: [{ body: "We are investigating delays." }],
          },
        ],
      }),
    );
    try {
      const result = yield* runRead(enabled([manifest("github-status")]), threads);
      expect(result).toEqual({
        summary: "Degraded performance",
        rows: [
          {
            id: "incident:delay",
            title: "Actions delays",
            subtitle: "investigating",
            detail: "We are investigating delays.",
          },
          { id: "component:actions", title: "Actions", subtitle: "degraded performance" },
        ],
      });
      expect(request).toHaveBeenCalledExactlyOnceWith(
        new URL("https://www.githubstatus.com/api/v2/summary.json"),
        expect.objectContaining({ headers: { accept: "application/json" }, redirect: "error" }),
      );
    } finally {
      request.mockRestore();
    }
  }),
);

it.effect("returns the selected thread's recent run state", () =>
  Effect.gen(function* () {
    const run: OrchestrationV2Run = {
      id: RunId.make("run:sample"),
      threadId: thread.id,
      ordinal: 3,
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message:sample"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: thread.createdAt,
      startedAt: thread.createdAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const projection = { ...idleThreadProjection(thread), runs: [run] };
    const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(id === thread.id ? thread : null),
      getThreadRecords: () => Effect.succeed(projection),
      getThreadSnapshotWindow: () =>
        Effect.succeed({ schemaVersion: 2, snapshotSequence: 1, projection }),
    });
    const result = yield* runRead(enabled([manifest("thread-execution")]), threads);
    expect(result.rows).toMatchObject([
      { id: run.id, title: "Run 3", subtitle: "running · gpt-5" },
    ]);
  }),
);
