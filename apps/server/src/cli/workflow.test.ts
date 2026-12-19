import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { WorkflowRun, WorkflowStep } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { ThreadToolSessionConnector } from "./thread.ts";
import { workflowCommand } from "./workflow.ts";

const makeRun = (status: WorkflowRun["status"]): WorkflowRun => ({
  runId: "run-1",
  workflow: "review",
  version: 1,
  title: "review pr-1",
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: ["running", "waiting", "paused"].includes(status) ? null : "2026-11-20T00:00:00.000Z",
});

/** Runs `t3 workflow <args>` against a live-looking server whose t3_workflow is `call`. */
const runCli = (args: ReadonlyArray<string>, call: McpToolSession["call"]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    const error = yield* Command.runWith(workflowCommand, { version: "0.0.0" })([
      ...args,
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () =>
        Effect.succeed({
          call: (tool, input) => {
            calls.push(input);
            return call(tool, input);
          },
        }),
      ),
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    return {
      error,
      calls,
      logs: yield* TestConsole.logLines,
      errors: yield* TestConsole.errorLines,
    };
  }).pipe(
    Effect.scoped,
    // Not this process's own: a test run inside an agent's thread would answer as that thread.
    Effect.provideService(HostProcess.Environment, {}),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

/** Answers each action with the run in `status`, as the server does. */
const serving =
  (status: WorkflowRun["status"]): McpToolSession["call"] =>
  () =>
    Effect.succeed({ structuredContent: { run: makeRun(status), steps: [] } });

it.effect("cancel sends --reason, and steers nothing when the run cannot take it", () =>
  Effect.gen(function* () {
    const cancelled = yield* runCli(
      ["cancel", "run-1", "--reason", "superseded"],
      serving("running"),
    );
    assert.deepStrictEqual(cancelled.calls.at(-1), {
      action: "cancel",
      runId: "run-1",
      reason: "superseded",
    });

    for (const [command, status, said] of [
      ["cancel", "completed", "Run run-1 is completed; nothing to cancel."],
      ["resume", "waiting", "Run run-1 is waiting; nothing to resume."],
      ["resume", "cancelled", "Run run-1 is cancelled; nothing to resume."],
    ] as const) {
      const { error, calls, errors } = yield* runCli([command, "run-1"], serving(status));
      assert.isUndefined(error, command);
      assert.deepStrictEqual(
        calls.map((input) => input.action),
        ["read"],
      );
      assert.include(errors, said);
    }
  }),
);

it.effect("list pages with --limit and --before, and says on stderr when more runs follow", () =>
  Effect.gen(function* () {
    const page =
      (more: boolean): McpToolSession["call"] =>
      () =>
        Effect.succeed({ structuredContent: { runs: [makeRun("completed")], more } });
    // Stderr is kept across calls in a test, so the quiet last page goes first.
    const last = yield* runCli(["list", "--limit", "1", "--before", "run-0"], page(false));
    assert.isUndefined(last.error);
    assert.deepStrictEqual(last.calls, [{ action: "list", limit: 1, before: "run-0" }]);
    assert.deepStrictEqual(last.errors, []);

    const first = yield* runCli(["list", "--limit", "1"], page(true));
    assert.deepStrictEqual(first.calls, [{ action: "list", limit: 1 }]);
    assert.include(first.errors, "More runs follow: pass --before run-1 for the next page.");
  }),
);

it.effect(
  "show --json preserves structured step results past 8,000 chars and resultCompleteness",
  () =>
    Effect.gen(function* () {
      const bigObject = { payload: "x".repeat(8_001 - '{"payload":""}'.length) };
      const steps: ReadonlyArray<WorkflowStep> = [
        {
          name: "build",
          kind: "step",
          status: "completed",
          attempts: 1,
          detail: null,
          threadId: null,
          environmentId: null,
          result: bigObject,
          said: null,
          startedAt: "2026-11-20T00:00:00.000Z",
          endedAt: "2026-11-20T00:00:01.000Z",
        },
        {
          name: "legacy",
          kind: "step",
          status: "completed",
          attempts: 1,
          detail: null,
          threadId: null,
          environmentId: null,
          result: '{"old":"clipped…',
          resultCompleteness: "truncated",
          said: null,
          startedAt: "2026-11-20T00:00:01.000Z",
          endedAt: "2026-11-20T00:00:02.000Z",
        },
        {
          name: "legacy-ambiguous",
          kind: "step",
          status: "completed",
          attempts: 1,
          detail: null,
          threadId: null,
          environmentId: null,
          result: '{"k":"ambiguous…',
          resultCompleteness: "unknown",
          said: null,
          startedAt: "2026-11-20T00:00:02.000Z",
          endedAt: "2026-11-20T00:00:03.000Z",
        },
      ];
      const shown = yield* runCli(["show", "run-1", "--json"], () =>
        Effect.succeed({ structuredContent: { run: makeRun("completed"), steps } }),
      );
      assert.isUndefined(shown.error);
      const parsed = JSON.parse(String(shown.logs.at(-1))) as {
        readonly steps: ReadonlyArray<WorkflowStep>;
      };
      assert.deepStrictEqual(parsed.steps[0]?.result, bigObject);
      assert.isUndefined(parsed.steps[0]?.resultCompleteness);
      assert.strictEqual(parsed.steps[1]?.result, '{"old":"clipped…');
      assert.strictEqual(parsed.steps[1]?.resultCompleteness, "truncated");
      assert.strictEqual(parsed.steps[2]?.result, '{"k":"ambiguous…');
      assert.strictEqual(parsed.steps[2]?.resultCompleteness, "unknown");
    }),
);
