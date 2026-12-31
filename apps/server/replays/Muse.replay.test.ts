import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type {
  ProviderReplayEntry,
  ProviderReplayTranscript,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import {
  materializeMuseReplayWorkspace,
  MuseOrchestratorReplayHarness,
} from "../src/orchestration-v2/Adapters/MuseAdapter.testkit.ts";
import { projectionFor } from "../testkit/fixtures/shared.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  type ReplayFixtureCase,
  runReplayFixture,
} from "../testkit/ProviderReplayFixtures.ts";

const runMuseFixture = (input: ReplayFixtureCase) =>
  runReplayFixture({
    ...input,
    harness: MuseOrchestratorReplayHarness,
    materializeWorkspace: materializeMuseReplayWorkspace,
  }).pipe(Effect.provide(NodeCrypto.layerSecureRandom));

const WORKFLOW_END = "workflow-end";

/** Adds a second turn that is stopped while the first turn's workflow runs, then ends the workflow. */
const withStoppedSecondTurn = (recorded: ProviderReplayTranscript): ProviderReplayTranscript => {
  const { entries } = recorded;
  const start = entries.find((entry) => "label" in entry && entry.label === "turn/start");
  const firstEnd = entries.findIndex(
    (entry) => "label" in entry && entry.label === "turn/completed",
  );
  const workflowEnd = entries.findLast(
    (entry) =>
      entry.type === "emit_inbound" &&
      entry.label === "item/completed" &&
      JSON.stringify(entry.frame).includes('"kind":"workflow"'),
  );
  if (start?.type !== "expect_outbound" || firstEnd === -1 || workflowEnd?.type !== "emit_inbound")
    throw new Error("The muse_workflow recording has changed shape.");
  const [[sessionId, startId, firstTurnId] = []] = (recorded.metadata?.commandIds ??
    []) as string[][];
  const turnId = "second-turn";
  const interruptId = "second-turn-stop";
  const inbound = (label: string, frame: object): ProviderReplayEntry => ({
    type: "emit_inbound",
    label,
    frame: { jsonrpc: "2.0", ...frame },
  });
  const { params, ...startFrame } = start.frame as { params: { input: ReadonlyArray<unknown> } };
  return {
    ...recorded,
    metadata: {
      ...recorded.metadata,
      commandIds: [[sessionId, startId, firstTurnId, turnId, interruptId]],
    },
    entries: [
      ...entries.slice(0, firstEnd + 1),
      {
        ...start,
        frame: {
          ...startFrame,
          id: 4,
          params: {
            ...params,
            input: [params.input[0], { type: "text", text: "Next" }],
            displayText: "Next",
            commandId: turnId,
          },
        },
      },
      inbound("response:turn/start", {
        id: 4,
        result: { commandId: turnId, status: "accepted", turnId, disposition: "started" },
      }),
      inbound("turn/started", { method: "turn/started", params: { sessionId, turnId } }),
      {
        type: "expect_outbound",
        label: "turn/interrupt",
        frame: {
          jsonrpc: "2.0",
          id: 5,
          method: "turn/interrupt",
          params: { sessionId, turnId, commandId: interruptId },
        },
      },
      inbound("response:turn/interrupt", {
        id: 5,
        result: { commandId: interruptId, status: "accepted", turnId },
      }),
      inbound("turn/completed", {
        method: "turn/completed",
        params: { sessionId, turnId, terminal: "cancelled" },
      }),
      { ...workflowEnd, label: WORKFLOW_END },
    ],
  };
};

describe("Muse replay fixtures", () => {
  itRunsReplayFixtures("muse", runMuseFixture);

  it.effect("takes a workflow that outlived a Stop off the thread's list once it ends", () => {
    const fixture = findReplayFixture("muse_workflow")!;
    return runMuseFixture({
      fixtureName: fixture.name,
      buildInput: () => ({
        steps: [
          ...fixture.buildInput().steps.slice(0, 1),
          { type: "message", text: "Next" },
          { type: "interrupt", targetRunIndex: 2 },
          { type: "release_replay_gate", label: WORKFLOW_END },
          {
            type: "await_run_status",
            targetRunIndex: 1,
            status: "completed",
            waitForTurnItemType: "dynamic_tool",
            waitForTurnItemStatus: "completed",
          },
          { type: "await_no_background_work" },
        ],
      }),
      transformTranscript: withStoppedSecondTurn,
      driver: {
        ...fixture.providers[0]!,
        assertOutput: (result, transcript) => {
          const { runs, turnItems, providerThreads } = projectionFor(result, transcript.scenario);
          assert.deepEqual(
            runs.map((run) => run.status),
            ["completed", "interrupted"],
          );
          const workflow = turnItems.find((item) => item.type === "dynamic_tool");
          const statuses = result.domainEvents.flatMap((event) =>
            event.type === "turn-item.updated" && event.payload.id === workflow?.id
              ? [event.payload.status]
              : [],
          );
          assert.notInclude(statuses, "interrupted", "Stop leaves the running workflow alone");
          assert.equal(workflow?.status, "completed");
          assert.deepEqual(providerThreads[0]?.pendingBackgroundTasks, []);
        },
      },
    });
  });
});
