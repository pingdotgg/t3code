import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ScheduledTaskId,
  WS_METHODS,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { setRpcFailureListener } from "../problemAnalytics/rpcFailure.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, runAtomCommand } from "./runtime.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const granted: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthOrchestrationOperateScope],
  permissions: [AuthOrchestrationOperateScope],
};
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.success(granted)),
);
const env = EnvironmentId.make("target");
const runtime = Atom.runtime(
  Layer.succeed(EnvironmentRegistry, {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) => effect,
  } as unknown as EnvironmentRegistry["Service"]),
);
const unreachable = createEnvironmentRpcCommand(runtime, {
  label: "test.delete",
  tag: WS_METHODS.scheduledTasksDelete,
  execute: () =>
    Effect.fail(new EnvironmentRpcUnavailableError({ environmentId: env, message: "gone" })),
});
const target = { environmentId: env, input: { id: ScheduledTaskId.make("task") } };

afterEach(() => setRpcFailureListener(null));

describe("rpc_failed reports", () => {
  it("reports a failed request the person started, not one the app started by itself", async () => {
    const reports: string[] = [];
    setRpcFailureListener((method, reason) => reports.push(`${method}:${reason}`));
    const registry = AtomRegistry.make();
    const unmount = registry.mount(sessions(env));
    try {
      const quiet = { reportFailure: false, reportDefect: false };
      await runAtomCommand(registry, unreachable, target, { ...quiet, background: true });
      expect(reports).toEqual([]);
      await runAtomCommand(registry, unreachable, target, quiet);
      expect(reports).toEqual(["scheduled_tasks.delete:disconnected"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});
