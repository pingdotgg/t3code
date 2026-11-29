import {
  EnvironmentId,
  ProviderDriverKind,
  RunId,
  TurnItemId,
  type OrchestrationV2PlanStep,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ActiveStepsBar } from "./ActiveStepsBar";
import { deriveActiveSteps } from "@t3tools/client-runtime/state/orchestration-v2-projection";

const runId = RunId.make("run");
const runs = [{ id: runId, ordinal: 1, startedAt: DateTime.makeUnsafe(0) }];

function Strip({ steps, codey }: { steps: readonly OrchestrationV2PlanStep[]; codey?: boolean }) {
  const progress = deriveActiveSteps(
    [
      {
        item: {
          type: "todo_list",
          id: TurnItemId.make("plan"),
          runId,
          steps,
          ...(codey
            ? {
                nativeItemRef: {
                  driver: ProviderDriverKind.make("codey"),
                  nativeId: "task-list:turn",
                  strength: "strong" as const,
                },
              }
            : {}),
        },
      },
    ],
    null,
    runs,
  );
  return progress ? (
    <ActiveStepsBar
      progress={progress}
      activeWorkStartedAt={null}
      environmentId={EnvironmentId.make("env")}
    />
  ) : null;
}

it("shows incomplete step segments, discloses the checklist, then hides when finished", async () => {
  const steps = [
    { id: "1", text: "Inspect", status: "completed" },
    { id: "2", text: "Update", status: "running" },
    { id: "3", text: "Verify", status: "pending" },
  ] as const;
  await using screen = await render(<Strip steps={steps} />, { router: false }); // no routes involved
  const toggle = screen.getByRole("button", { name: /Step 2\/3.*Update/ });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(
    Array.from(
      toggle.element().querySelectorAll<HTMLElement>("[data-step-segment]"),
      (segment) => segment.dataset.stepSegment,
    ),
  ).toEqual(["completed", "running", "pending"]);
  await expect.element(screen.getByRole("list")).not.toBeInTheDocument();
  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByRole("listitem")).toHaveLength(3);
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByRole("list")).not.toBeInTheDocument();
  await screen.rerender(<Strip steps={steps.map((step) => ({ ...step, status: "completed" }))} />);
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});

it("renders sequential Codey snapshots and clears the step bar", async () => {
  const inspect = { id: "step-1", text: "Inspect", status: "running" } as const;
  const verify = { id: "step-2", text: "Verify", status: "pending" } as const;
  await using screen = await render(<Strip steps={[inspect, verify]} codey />, { router: false });
  await expect.element(screen.getByRole("button", { name: /Step 1\/2.*Inspect/ })).toBeVisible();
  await screen.rerender(
    <Strip
      codey
      steps={[
        { ...inspect, status: "completed" },
        { ...verify, status: "running" },
      ]}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: /Step 2\/2.*Verify/ }));
  await expect.element(screen.getByRole("listitem")).toHaveLength(2);
  await screen.rerender(<Strip codey steps={[]} />);
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
