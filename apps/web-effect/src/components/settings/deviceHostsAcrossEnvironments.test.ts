import { EnvironmentId, SshDeviceHostConfig } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import type { DeviceHostsMember } from "../../queries/settings/GetDeviceHostsAcrossEnvironments.ts";
import { groupSshHosts } from "./deviceHostsAcrossEnvironments.ts";

const host = Schema.decodeSync(SshDeviceHostConfig);
const shared = host({ id: "shared", label: "Mac mini", target: "julius@mini" });
const tunnel = host({
  id: "tunnel",
  label: "Mac mini (tunnel)",
  target: "julius@mini",
  port: 2222,
});

const member = (id: string, ssh: ReadonlyArray<SshDeviceHostConfig>): DeviceHostsMember => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  devicesEnabled: true,
  hosts: {
    ssh,
    eas: [],
    simlock: [],
    simlockEnabled: false,
    supportsEas: false,
    supportsSimlock: false,
    supportsHostRetry: false,
  },
});

it("groups SSH hosts by full destination, not by target alone (#51537)", () => {
  const groups = groupSshHosts([member("a", [shared, tunnel]), member("b", [shared, tunnel])]);
  assert.deepStrictEqual(
    groups?.map((group) => [group.host.id, group.holders.length]),
    [
      ["shared", 2],
      ["tunnel", 2],
    ],
  );
  assert.isNull(
    groupSshHosts([
      member("a", [shared]),
      member("b", [host({ id: "renamed", label: "Studio", target: "julius@mini" })]),
    ]),
  );
});
