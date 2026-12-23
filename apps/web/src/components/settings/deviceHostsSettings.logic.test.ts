import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SshDeviceHostConfig } from "@t3tools/contracts/device";
import { describe, expect, it } from "vite-plus/test";
import {
  deviceHostRemoved,
  groupDeviceHosts,
  updateDeviceHosts,
} from "./deviceHostsSettings.logic";

describe("device host changes across environments", () => {
  const shared = {
    kind: "ssh" as const,
    id: "shared",
    label: "Mac mini",
    target: "julius@macmini",
  };
  const local = { kind: "ssh" as const, id: "other", label: "Android", target: "julius@android" };

  it("adds to differing host lists without losing environment-specific hosts, including on retry", () => {
    const environments = [[], [local], [shared, local]];
    const saved = environments.map((hosts) => updateDeviceHosts(hosts, shared, false));
    expect(saved).toEqual([[shared], [local, shared], [shared, local]]);
    expect(saved.map((hosts) => updateDeviceHosts(hosts, shared, false))).toEqual(saved);
  });

  // regression: #11541 device settings edits must apply to selected environments only
  it("edits and removes the shared host while preserving unrelated hosts", () => {
    const edited = { ...shared, target: "julius@new-address" };
    const saved = [[shared], [local, shared]].map((hosts) =>
      updateDeviceHosts(hosts, edited, false),
    );
    expect(saved).toEqual([[edited], [local, edited]]);
    expect(saved.map((hosts) => updateDeviceHosts(hosts, edited, true))).toEqual([[], [local]]);
  });

  it("groups hosts by full SSH destination, not by target alone", () => {
    const tunnel = { ...shared, id: "tunnel", label: "Mac mini (tunnel)", port: 2222 };
    const environment = (id: string, hosts: ReadonlyArray<SshDeviceHostConfig>) => ({
      environmentId: id as EnvironmentId,
      label: id,
      hosts,
    });
    const groups = groupDeviceHosts([
      environment("a", [shared, tunnel]),
      environment("b", [shared, tunnel]),
    ]);
    expect(groups?.map((group) => [group.host.id, group.members.length])).toEqual([
      ["shared", 2],
      ["tunnel", 2],
    ]);
    expect(
      groupDeviceHosts([
        environment("a", [shared]),
        environment("b", [{ ...shared, id: "renamed", label: "Studio" }]),
      ]),
    ).toBeNull();
  });

  it("reports an edited host as removed only when no loaded list still holds it", () => {
    const moved = { ...shared, id: "re-added" };
    expect(deviceHostRemoved([[local], [shared]], shared)).toBe(false);
    expect(deviceHostRemoved([[moved]], shared)).toBe(false);
    expect(deviceHostRemoved([[{ ...moved, label: "Replacement" }]], shared)).toBe(true);
    expect(() =>
      updateDeviceHosts(
        [{ ...moved, label: "Replacement" }],
        { ...shared, port: 2222 },
        false,
        shared,
      ),
    ).toThrow("This device host no longer exists.");
    expect(deviceHostRemoved([[local], []], shared)).toBe(true);
    expect(deviceHostRemoved([], shared)).toBe(false);
  });
});
