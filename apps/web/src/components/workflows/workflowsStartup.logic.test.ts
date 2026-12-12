import { expect, it } from "vite-plus/test";

import { environmentStarting } from "./workflowsStartup.logic";

const cold = {
  phase: "connecting",
  unreachable: false,
  hasServerConfig: false,
  connectedBefore: false,
} as const;

it.each([
  ["a first connection", cold, true],
  ["a connected environment", { ...cold, phase: "connected", hasServerConfig: true }, false],
  // A draft in the open editor depends on this: a reconnect must not read as a start.
  [
    "a reconnect after a failed probe",
    { ...cold, hasServerConfig: true, connectedBefore: true },
    false,
  ],
] as const)("%s", (_name, input, starting) => {
  expect(environmentStarting(input)).toBe(starting);
});
