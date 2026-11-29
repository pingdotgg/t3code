import { ProviderDriverKind, RunId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { deriveActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";

const runId = RunId.make("run");
const completed = { id: "1", text: "Inspect", status: "completed" } as const;
const pending = { id: "2", text: "Update", status: "pending" } as const;
const running = { id: "3", text: "Verify", status: "running" } as const;
const codey = {
  driver: ProviderDriverKind.make("codey"),
  nativeId: "task-list:turn",
  strength: "strong",
} as const;

it("uses the last non-empty checklist and prefers a running step over a pending one", () => {
  const entries = [
    { item: { type: "todo_list", id: TurnItemId.make("old"), runId, steps: [running] } },
    {
      item: {
        type: "todo_list",
        id: TurnItemId.make("current"),
        runId,
        steps: [completed, pending, running],
      },
    },
    { item: { type: "todo_list", id: TurnItemId.make("empty"), runId, steps: [] } },
  ] as const;
  expect(deriveActiveSteps(entries, null, [])).toMatchObject({
    id: "current",
    activeStep: running,
    currentNumber: 2,
    completedCount: 1,
    total: 3,
    isWorking: false,
  });
});

it("hides a finished checklist unless its own run is still working", () => {
  const entries = [
    { item: { type: "todo_list", id: TurnItemId.make("finished"), runId, steps: [completed] } },
  ] as const;
  expect(deriveActiveSteps(entries, null, [])).toBeNull();
  expect(deriveActiveSteps(entries, RunId.make("different-run"), [])).toBeNull();
  expect(deriveActiveSteps(entries, runId, [])).toMatchObject({
    activeStep: completed,
    currentNumber: 1,
    isWorking: true,
  });
});

it("keeps Codey steps only until the checklist is cleared or a newer run starts", () => {
  const active = {
    type: "todo_list",
    id: TurnItemId.make("codey"),
    runId,
    nativeItemRef: codey,
    steps: [completed, running],
  } as const;
  const runs = [
    { id: RunId.make("queued-run"), ordinal: 3, startedAt: null },
    { id: runId, ordinal: 1, startedAt: DateTime.makeUnsafe(0) },
  ];
  const next = { id: RunId.make("next-run"), ordinal: 2, startedAt: DateTime.makeUnsafe(1) };
  const entries = [{ item: active }];
  expect(deriveActiveSteps(entries, null, runs)?.activeStep).toEqual(running);
  expect(deriveActiveSteps(entries, next.id, runs)).toBeNull();
  expect(deriveActiveSteps(entries, null, [next, ...runs])).toBeNull();
  expect(
    deriveActiveSteps(
      [
        { item: active },
        {
          item: { ...active, id: TurnItemId.make("clear"), steps: [] },
        },
      ],
      null,
      runs,
    ),
  ).toBeNull();
});
