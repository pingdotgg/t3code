import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  ThreadId,
  type ThreadMetadataMcpUpdateInput,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vite-plus/test";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

const threadId = ThreadId.make("thread:brief-status");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:brief-status"),
  requestNamespace: "brief-status",
  thread: {
    threadId,
    providerSessionId: "provider-session:brief-status",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** Runs one update against a thread that echoes its dispatched brief back, as the store would. */
const run = (update: ThreadMetadataMcpUpdateInput) => {
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  const layer = ThreadMetadataMcpService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              const brief =
                command.type === "thread.metadata.update" && command.brief != null
                  ? { ...command.brief, updatedAt: "2026-03-01T00:00:00.000Z" }
                  : null;
              return {
                sequence: 1,
                storedEvents: [
                  {
                    event: {
                      type: "thread.metadata-updated",
                      payload: {
                        ...liveThreadShell(threadId),
                        brief,
                        updatedAt: DateTime.makeUnsafe("2026-03-01T00:00:00.000Z"),
                      } as unknown as OrchestrationV2AppThread,
                    },
                  },
                ],
              } as never;
            }),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        NodeCrypto.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
    const result = yield* service.update(scope, update);
    return { result, dispatched };
  }).pipe(Effect.provide(layer), Effect.runPromise);
};

it("stores the agent's status with its brief and answers it back", async () => {
  const status = "We are fixing the stall.\nTwo of three fixes are in.";
  const { result, dispatched } = await run({
    action: "brief",
    goal: "Fix the stall",
    next: "Land #12",
    status,
  });
  expect(dispatched[0]).toMatchObject({
    brief: { goal: "Fix the stall", next: "Land #12", status },
  });
  expect(result.brief).toEqual({ goal: "Fix the stall", next: "Land #12", status });
});

it("cuts a status over the limit at the limit, and sends none when the agent left it out", async () => {
  const long = await run({ action: "brief", goal: "g", status: "word ".repeat(400) });
  const sent = (long.dispatched[0] as { brief: { status: string } }).brief.status;
  expect(sent.length).toBeLessThanOrEqual(1_200);
  expect(sent.endsWith("…")).toBe(true);

  const none = await run({ action: "brief", goal: "g" });
  expect((none.dispatched[0] as { brief: object }).brief).toEqual({ goal: "g", next: null });
  expect(none.result.brief).toEqual({ goal: "g", next: null });
});
