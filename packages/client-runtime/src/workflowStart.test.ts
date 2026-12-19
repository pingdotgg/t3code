import { describe, expect, it } from "vite-plus/test";

import { parseWorkflowStartInput, startableWorkflows, workflowStartHint } from "./workflowStart.ts";

describe("parseWorkflowStartInput", () => {
  it("starts with an empty object when nothing is typed", () => {
    expect(parseWorkflowStartInput("  \n")).toEqual({ ok: true, input: {} });
  });

  it("passes any JSON value through for the server to check", () => {
    expect(parseWorkflowStartInput('{"issue": 12}')).toEqual({ ok: true, input: { issue: 12 } });
    expect(parseWorkflowStartInput("[1, 2]")).toEqual({ ok: true, input: [1, 2] });
    expect(parseWorkflowStartInput('"text"')).toEqual({ ok: true, input: "text" });
  });

  it("refuses text that isn't JSON, saying so", () => {
    const parsed = parseWorkflowStartInput("{issue: 12}");
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toMatch(/^The input isn't valid JSON: /);
  });
});

describe("startableWorkflows", () => {
  it("lists every workflow by name, without changing what it was given", () => {
    const given = [
      { name: "triage", version: 2, triggers: ["every 1h"] },
      { name: "bot", version: 4, triggers: [] },
    ];
    expect(startableWorkflows(given).map((workflow) => workflow.name)).toEqual(["bot", "triage"]);
    expect(given[0]!.name).toBe("triage");
  });
});

describe("workflowStartHint", () => {
  it("says what else starts a workflow", () => {
    expect(workflowStartHint({ name: "bot", version: 1, triggers: [] })).toBe("Started by hand");
    expect(
      workflowStartHint({ name: "triage", version: 1, triggers: ["every 1h", "webhook issues"] }),
    ).toBe("Also: every 1h, webhook issues");
  });
});
