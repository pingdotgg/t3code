import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { claimProjectScriptLaunch } from "./projectScriptLaunch.ts";

it("claims a script launch once per thread until it is released", () => {
  const environmentId = EnvironmentId.make("env-1");
  const launch = (threadId: string, command = "pnpm dev") =>
    claimProjectScriptLaunch({
      environmentId,
      threadId: ThreadId.make(threadId),
      script: { id: "dev", command },
    });

  const release = launch("thread-1");
  expect(release).not.toBeNull();
  expect(launch("thread-1")).toBeNull();
  const releaseOthers = [launch("thread-2"), launch("thread-1", "pnpm test")];
  expect(releaseOthers).not.toContain(null);

  // A launch that failed can be retried from any control as soon as it settles.
  release?.();
  const retried = launch("thread-1");
  expect(retried).not.toBeNull();

  // A stale release leaves the retry's claim alone.
  release?.();
  expect(launch("thread-1")).toBeNull();
  for (const done of [retried, ...releaseOthers]) done?.();
  expect(launch("thread-1")).not.toBeNull();
});
