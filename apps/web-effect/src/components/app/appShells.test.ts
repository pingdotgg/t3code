import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { shellsBootstrapped } from "./appShells.ts";

describe("App shells", () => {
  it("say the workspace is loaded only once every environment loaded or stopped trying, as apps/web (#51977)", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const entry = (environmentId: EnvironmentId, phase: string, attempt = 0) => ({
      environmentId,
      label: environmentId,
      primary: environmentId === local,
      phase,
      error: null,
      address: null,
      attempt,
    });
    const loaded = Object.assign(
      [
        {
          args: { environmentId: local },
          result: AsyncResult.success({ projects: [], threads: [] }),
          patched: false,
        },
      ],
      { get: () => Option.none() },
    );
    const bootstrapped = (
      environments: ReadonlyArray<ReturnType<typeof entry>>,
      environmentsReady = true,
    ) => shellsBootstrapped(loaded, { environments, environmentsReady });

    assert.isFalse(bootstrapped([], false));
    // The catalog can list a remote before it discovers the primary.
    assert.isFalse(bootstrapped([entry(remote, "offline")]));
    // A remote reads as available until its supervisor publishes.
    assert.isFalse(bootstrapped([entry(local, "connected"), entry(remote, "available")]));
    assert.isFalse(bootstrapped([entry(local, "connected"), entry(remote, "connecting")]));
    assert.isFalse(bootstrapped([entry(local, "connected"), entry(remote, "backoff", 1)]));
    assert.isTrue(bootstrapped([entry(local, "connected"), entry(remote, "offline")]));
    assert.isTrue(bootstrapped([entry(local, "connected"), entry(remote, "backoff", 3)]));
  });
});
