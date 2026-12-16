import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { YourMachinesListResult } from "./yourMachines.ts";

// As the wire decodes them.
const decodeDescriptor = Schema.decodeUnknownExit(
  Schema.toCodecJson(ExecutionEnvironmentDescriptor),
);
const decodeMachines = Schema.decodeUnknownExit(Schema.toCodecJson(YourMachinesListResult));

const COMMIT = "3ab58d26230000000000000000000000000000aa";

/** A descriptor as a server before build identity sends it. */
const oldDescriptor = {
  environmentId: "env-zone",
  label: "Wrangler",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.1.15",
  capabilities: { repositoryIdentity: true },
};

const zoneBuild = { kind: "zone", commit: COMMIT, builtAt: "2026-12-13T01:02:03Z" };

const oldMachine = {
  environmentId: "env-zone",
  label: "Wrangler",
  health: "reachable",
  routes: [{ url: "http://100.64.0.3:7480", kind: "tailnet" }],
  route: { url: "http://100.64.0.3:7480", kind: "tailnet" },
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.1.15",
  alwaysOn: true,
  missingCapabilities: [],
  lastSeenAt: "2026-12-13T02:00:00.000Z",
  lastError: null,
};

const decoded = <A>(exit: Exit.Exit<A, unknown>): A => {
  if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
  return exit.value;
};

describe("a server's build identity", () => {
  it("decodes an older server's descriptor, which doesn't say", () => {
    expect(decoded(decodeDescriptor(oldDescriptor)).build).toBeUndefined();
  });

  it("carries the build a server says it runs", () => {
    expect(decoded(decodeDescriptor({ ...oldDescriptor, build: zoneBuild })).build).toEqual(
      zoneBuild,
    );
    const dev = { kind: "dev", commit: null, builtAt: null };
    expect(decoded(decodeDescriptor({ ...oldDescriptor, build: dev })).build).toEqual(dev);
  });

  it("drops a build it can't read, and keeps the rest of the descriptor", () => {
    for (const build of [
      { ...zoneBuild, kind: "nightly" },
      { ...zoneBuild, commit: "3ab58d2" },
      { ...zoneBuild, builtAt: "yesterday" },
      "zone",
    ]) {
      const descriptor = decoded(decodeDescriptor({ ...oldDescriptor, build }));
      expect(descriptor.build).toBeUndefined();
      expect(descriptor.serverVersion).toBe("0.1.15");
    }
  });

  it("lists a machine with its build, and one from an older server without", () => {
    const result = decoded(
      decodeMachines({
        enabled: true,
        machines: [oldMachine, { ...oldMachine, environmentId: "env-mini", build: zoneBuild }],
      }),
    );
    expect(result.machines[0]?.build).toBeUndefined();
    expect(result.machines[1]?.build).toEqual(zoneBuild);
  });
});
