import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";
import { ExclusiveServerLockId } from "../serverOwnership.ts";
import { isProcessAlive, processOwnerIsLive } from "../serverRuntimeState.ts";
import type { SetupOwner } from "./CommandReceiptStore.ts";

// Services can close without their process exiting, even when an outage
// prevents the final write that releases their setup claims.
const liveLaunchServices = new Set<string>();

export const register = Effect.fn("workspaceSetupOwner.register")(function* () {
  const lockId = yield* ExclusiveServerLockId;
  const serviceId = yield* randomUuidV4;
  yield* Effect.acquireRelease(
    Effect.sync(() => liveLaunchServices.add(serviceId)),
    () => Effect.sync(() => liveLaunchServices.delete(serviceId)),
  );
  return {
    pid: process.pid,
    startedAt: performance.timeOrigin,
    serviceId,
    ...(lockId === undefined ? {} : { lockId }),
  };
});

export const isLive = Effect.fn("workspaceSetupOwner.isLive")(function* (
  owner: NonNullable<typeof SetupOwner.Type>,
  lockId: string | undefined,
  runner?: ProcessRunner.ProcessRunner["Service"],
) {
  if (owner.pid === process.pid) {
    return owner.startedAt === performance.timeOrigin && liveLaunchServices.has(owner.serviceId);
  }
  // Another process cannot still hold this exact lock file. Different
  // state directories can share a database, so no other lock proves exit.
  if (lockId !== undefined && lockId === owner.lockId) return false;
  // Never start a subprocess inside a SQLite transaction. A launch retry
  // outside the transaction can also check whether a PID was reused.
  return runner ? yield* processOwnerIsLive(runner, owner) : isProcessAlive(owner.pid);
});
