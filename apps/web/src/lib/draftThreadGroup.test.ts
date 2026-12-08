import { describe, expect, it, vi } from "vite-plus/test";
import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";

const shells = vi.hoisted(() => ({ current: [] as Array<{ group?: ThreadGroup }> }));

vi.mock("../state/entities", () => ({
  readEnvironmentThreadGroupsEnabled: () => true,
  readThreadShells: () => shells.current,
}));

import { draftSendGroup } from "./draftThreadGroup";

const environmentId = "environment-1" as EnvironmentId;
const draftGroup = { id: "group-1", name: "Old name" } as ThreadGroup;

describe("draftSendGroup", () => {
  it("sends under the group's current name", () => {
    const renamed = { id: "group-1", name: "New name" } as ThreadGroup;
    shells.current = [{}, { group: renamed }];
    expect(draftSendGroup(draftGroup, environmentId)).toBe(renamed);
  });

  it("does not bring back a group that was ungrouped while the draft was open", () => {
    shells.current = [{}];
    expect(draftSendGroup(draftGroup, environmentId)).toBeUndefined();
  });
});
