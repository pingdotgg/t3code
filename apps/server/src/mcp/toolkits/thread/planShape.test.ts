import { assert, it } from "@effect/vitest";

import { planShapeProblem } from "./handlers.ts";

it("checks how a plan lays out its sub-requirements", () => {
  const good = [
    { ref: "api", title: "API" },
    { ref: "refund", title: "Refunds", subRequirement: true, waitsOn: ["api"] },
    { ref: "r1", title: "Refund API", partOf: "refund" },
    { ref: "r2", title: "Reconcile", partOf: "refund", waitsOn: ["r1"] },
    { ref: "live", title: "Go live", waitsOn: ["refund"] },
  ];
  assert.isNull(planShapeProblem(good));
  assert.isNull(planShapeProblem([{ ref: "a", title: "A" }]));

  // One task is not a sub-requirement's worth.
  assert.include(
    planShapeProblem(good.filter((task) => task.ref !== "r2")) ?? "",
    "make it an ordinary task",
  );
  // A sub-requirement's steps belong to its tasks.
  assert.include(
    planShapeProblem(
      good.map((task) => (task.ref === "refund" ? { ...task, steps: [{ text: "Do it" }] } : task)),
    ) ?? "",
    "give its steps to its tasks",
  );
  // Its tasks wait only inside it.
  assert.include(
    planShapeProblem(
      good.map((task) => (task.ref === "r1" ? { ...task, waitsOn: ["api"] } : task)),
    ) ?? "",
    "outside its sub-requirement",
  );
  // `partOf` names a sub-requirement of the plan.
  assert.include(
    planShapeProblem([...good, { ref: "x", title: "X", partOf: "api" }]) ?? "",
    "no sub-requirement of this plan",
  );
});
