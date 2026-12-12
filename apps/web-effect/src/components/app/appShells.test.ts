import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { serverConfigsOf, shellsBootstrapped } from "./appShells.ts";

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

describe("App server configs", () => {
  it("names each environment's machine by its icon setting, else its platform", () => {
    const remote = EnvironmentId.make("remote");
    const primary = ServerConfigFixtures.serverConfig({
      environment: { platform: { machine: "laptop" } },
      settings: { environmentIcon: "mac-studio" },
    });
    const other = ServerConfigFixtures.serverConfig({
      environment: { environmentId: remote, platform: { machine: "linux" } },
    });
    const configs = serverConfigsOf(
      AsyncResult.success(primary),
      Object.assign(
        [{ args: { environmentId: remote }, result: AsyncResult.success(other), patched: false }],
        { get: () => Option.none() },
      ),
    );
    assert.deepStrictEqual(
      [...configs.environmentMachines],
      [
        [primary.environment.environmentId, "mac-studio"],
        [remote, "linux"],
      ],
    );
  });
});
