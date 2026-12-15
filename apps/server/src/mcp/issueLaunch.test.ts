import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { IssueLaunchPlan } from "../issue/IssueLaunchService.ts";
import { issuePipelineInput } from "./issueLaunch.ts";

const planWith = (markdown: string) => ({ markdown }) as IssueLaunchPlan;

it.each([
  { name: "no instructions", markdown: "# APP-1", prompt: "  ", clipped: false },
  {
    name: "an issue at the limit",
    markdown: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
    prompt: "Only fix the crash.",
    clipped: true,
  },
])("a pipeline from $name keeps the instructions whole and the input within the limit", (test) => {
  const input = issuePipelineInput(planWith(test.markdown), test.prompt);
  expect(input.length).toBeLessThanOrEqual(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  if (!test.prompt.trim()) return expect(input).toBe(test.markdown);
  // The issue, which anyone may have written, comes after the agent's own instructions.
  expect(input.startsWith(`${test.prompt}\n\n## Issue snapshot\n\n`)).toBe(true);
  expect(input.endsWith("[The rest of this issue was left out to fit the instructions.]")).toBe(
    test.clipped,
  );
});
