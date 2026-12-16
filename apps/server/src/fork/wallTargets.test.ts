// A walled thread's writes to other threads (fork/botTools.ts) go only where its wall covers, through the one gate every
// thread-writing tool shares: a queue edit, an answer to a question, a switch of agent, as a message is. A target it
// can't see (gone, deleted) is refused too, and so is a deletion of a saved task, which its launch never named.
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as OrchestratorHandlers from "../mcp/toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ThreadHandlers from "../mcp/toolkits/thread/handlers.ts";
import { ThreadToolkit } from "../mcp/toolkits/thread/tools.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { onlyMcpServers } from "./botTools.ts";

const servers = { github: { enabled: true }, search: { enabled: true } } as never;
const github = onlyMcpServers({ mcpServers: servers }, ["github"]);

type Target = ThreadToolOverrides | undefined | "missing" | "deleted";

/**
 * A tool called from a thread with `caller`'s switches, naming a thread with `target`'s: the refusal's code, "reached"
 * when it got past the gate to a service, or "past the gate" when it failed after it, as a stand-in had nothing to give.
 */
const callFrom = (
  caller: ThreadToolOverrides | undefined,
  target: Target,
  toolkit: "thread" | "orchestrator",
  name: string,
  args: object,
) => {
  const reached: Array<string> = [];
  const callerId = ThreadId.make("thread:bot");
  const record = (what: string) => () => Effect.sync(() => void reached.push(what)) as never;
  const layer = Layer.mergeAll(
    McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer),
    McpToolAccess.HandlersLayer.layer(OrchestratorHandlers.layer),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env"),
          requestNamespace: "provider:bot",
          thread: {
            threadId: callerId,
            providerSessionId: "provider:bot",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              id === callerId
                ? { ...liveThreadShell(id), toolOverrides: caller }
                : target === "missing"
                  ? null
                  : target === "deleted"
                    ? {
                        ...liveThreadShell(id),
                        deletedAt: DateTime.makeUnsafe("2026-12-12T00:00:00.000Z"),
                      }
                    : { ...liveThreadShell(id), toolOverrides: target },
            ),
          dispatch: record("dispatch"),
        }),
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
          deleteScheduledTask: record("delete"),
        }),
      ),
    ),
  );
  // Typed as run: the tools declare services these calls never reach, and one reached unprovided dies, past the gate.
  const handled = (toolkit === "thread"
    ? Effect.flatMap(ThreadToolkit, (tools) => tools.handle(name as "t3_queue", args as never))
    : Effect.flatMap(OrchestratorToolkit, (tools) =>
        tools.handle(name as "delete_scheduled_task", args as never),
      )) as unknown as Effect.Effect<Stream.Stream<{ readonly result: unknown }, Error>, Error>;
  return handled.pipe(
    Effect.flatMap((stream) => Stream.runCollect(stream)),
    Effect.map(
      (results) => (results.at(-1)?.result as { readonly code?: string } | undefined)?.code,
    ),
    Effect.catchCause(() => Effect.undefined),
    Effect.map((code) =>
      reached.length > 0 ? "reached" : code === "capability_denied" ? code : "past the gate",
    ),
    Effect.provide(layer),
  );
};

const other = "thread:other";
const writes = [
  ["thread", "t3_queue", { threadId: other, action: "cancel", queuedRunId: "run:queued" }],
  [
    "thread",
    "t3_pending_request",
    { threadId: other, action: "respond", requestId: "request:1", answers: { q: "yes" } },
  ],
  [
    "thread",
    "t3_thread_configure",
    { threadId: other, modelSelection: { instanceId: "ia", model: "model" } },
  ],
] as const;

it.effect(
  "a walled thread's queue edit, answer or agent switch on an unwalled thread is refused",
  () =>
    Effect.gen(function* () {
      for (const [toolkit, name, args] of writes) {
        assert.strictEqual(
          yield* callFrom(github, undefined, toolkit, name, args),
          "capability_denied",
          name,
        );
        // One its wall covers gets past the gate, as one from a thread without a wall does.
        assert.notStrictEqual(
          yield* callFrom(github, github, toolkit, name, args),
          "capability_denied",
          name,
        );
        assert.notStrictEqual(
          yield* callFrom(undefined, undefined, toolkit, name, args),
          "capability_denied",
          name,
        );
      }
    }),
);

it.effect(
  "a target whose wall isn't one is treated as unwalled: a walled thread doesn't write to it",
  () =>
    Effect.gen(function* () {
      const [toolkit, name, args] = writes[0];
      for (const malformed of [
        // The marker on, not off.
        { mcpServers: { "*limited-at-launch": true, "*allowed:github": true } },
        // Allowed names with no marker.
        { mcpServers: { "*allowed:github": true } },
        // The marker as no boolean at all.
        { mcpServers: { "*limited-at-launch": "false", "*allowed:github": true } } as never,
      ] satisfies ReadonlyArray<ThreadToolOverrides>) {
        assert.strictEqual(
          yield* callFrom(github, malformed, toolkit, name, args),
          "capability_denied",
        );
      }
    }),
);

it.effect("a walled thread writes to no thread it can't see, gone or deleted", () =>
  Effect.gen(function* () {
    for (const [toolkit, name, args] of writes) {
      for (const target of ["missing", "deleted"] as const) {
        assert.strictEqual(
          yield* callFrom(github, target, toolkit, name, args),
          "capability_denied",
          `${name} ${target}`,
        );
        // A thread without a wall goes on to the tool's own answer.
        assert.notStrictEqual(
          yield* callFrom(undefined, target, toolkit, name, args),
          "capability_denied",
          `${name} ${target}`,
        );
      }
    }
  }),
);

it.effect("a walled thread deletes no saved task", () =>
  Effect.gen(function* () {
    const args = { scheduledTaskId: "task-1" };
    assert.strictEqual(
      yield* callFrom(github, undefined, "orchestrator", "delete_scheduled_task", args),
      "capability_denied",
    );
    assert.strictEqual(
      yield* callFrom(undefined, undefined, "orchestrator", "delete_scheduled_task", args),
      "reached",
    );
  }),
);
