import { BoardCardId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { templatePlan } from "./boardTemplates";

describe("templates", () => {
  it("chains a template's steps, each waiting on the one before", () => {
    let n = 0;
    const plan = templatePlan(
      [
        { title: "Design doc", executor: "agent" },
        { title: "Confirm", executor: "human" },
        { title: "Build", executor: "agent" },
      ],
      () => BoardCardId.make(`card:${++n}`),
    );
    expect(plan.map((step) => [step.cardId, step.blockedBy, step.executor])).toEqual([
      ["card:1", [], "agent"],
      ["card:2", ["card:1"], "human"],
      ["card:3", ["card:2"], "agent"],
    ]);
  });
});
