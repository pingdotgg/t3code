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
  ["a first connection with a cached config", { ...cold, hasServerConfig: true }, true],
  ["an environment the catalog has not listed yet", { ...cold, phase: null }, true],
  ["a connection whose config has not arrived", { ...cold, phase: "connected" }, true],
  ["a connected environment", { ...cold, phase: "connected", hasServerConfig: true }, false],
  // A draft in the open editor depends on this: a reconnect must not read as a start.
  [
    "a reconnect after a failed probe",
    { ...cold, hasServerConfig: true, connectedBefore: true },
    false,
  ],
  ["a connection that failed", { ...cold, phase: "reconnecting" }, false],
  ["an environment that is offline", { ...cold, phase: "offline" }, false],
  ["an environment the app cannot reach", { ...cold, phase: null, unreachable: true }, false],
] as const)("%s", (_name, input, starting) => {
  expect(environmentStarting(input)).toBe(starting);
});
