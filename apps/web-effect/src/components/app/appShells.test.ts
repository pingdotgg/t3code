import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import * as ServerConfigFixtures from "../../services/ServerConfig.test-fixtures.ts";
import { serverConfigsOf } from "./appShells.ts";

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
