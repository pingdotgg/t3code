import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SshDeviceHostConfig } from "@t3tools/contracts/device";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import type { DeviceHostsMember } from "../../queries/settings/GetDeviceHostsAcrossEnvironments.ts";
import {
  easHostRemoved,
  groupSshHosts,
  sshHostRemoved,
  updateSshHosts,
} from "./deviceHostsAcrossEnvironments.ts";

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
    supportsEas: false,
    supportsSimlock: false,
    simlockLocked: false,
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

it("an open SSH host editor sees its host removed, and won't overwrite one added in its place", () => {
  assert.isFalse(sshHostRemoved([[shared]], shared));
  // Another machine holds the same host under its own id and name.
  assert.isFalse(sshHostRemoved([[{ ...shared, id: "other" }]], shared));
  assert.isTrue(sshHostRemoved([[tunnel]], shared));
  const replacement = { ...shared, id: "replacement", label: "Studio" };
  assert.isTrue(sshHostRemoved([[replacement]], shared));
  assert.deepStrictEqual(
    updateSshHosts([replacement], { ...shared, label: "Mini" }, false, shared),
    {
      problem: "This device host no longer exists.",
    },
  );
  // A removal still finds a host by its destination.
  assert.deepStrictEqual(updateSshHosts([shared], { ...shared, id: "copy" }, true), { hosts: [] });
});

it("an open Expo host editor sees its host removed once no environment lists it", () => {
  assert.isFalse(easHostRemoved([[{ id: "eas" }], []], "eas"));
  assert.isTrue(easHostRemoved([[], [{ id: "other" }]], "eas"));
  assert.isFalse(easHostRemoved([], "eas"));
});
