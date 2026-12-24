import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";

import { isLocalEnvironment } from "./Environments.ts";

const entry = (address: string | null, ssh?: boolean) => ({
  environmentId: EnvironmentId.make("env-1"),
  label: "Server",
  primary: false,
  phase: "connected",
  error: null,
  address,
  ...(ssh === undefined ? {} : { ssh }),
});

it("treats a loopback server as local unless an SSH tunnel reaches it, as apps/web", () => {
  assert.isTrue(isLocalEnvironment(entry("http://127.0.0.1:3773")));
  assert.isFalse(isLocalEnvironment(entry("http://127.0.0.1:41234", true)));
  assert.isFalse(isLocalEnvironment(entry("http://100.64.0.2:3773")));
  assert.isFalse(isLocalEnvironment(entry(null)));
  assert.isFalse(isLocalEnvironment(undefined));
});
