import type {
  LanGroupId,
  LanGroupMemberId,
  LanGroupPersonalAiState,
  ModelSelection,
  ProjectId,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createFakeLanGroupClient } from "../client/fakeClient";
import {
  createSettingsSaver,
  effectiveAiModel,
  effectiveAiProject,
  groupAiSettings,
  isAutoAccepted,
  knownGroups,
  splitRequests,
  withAutoAccept,
  withGroupAiSettings,
} from "./personalAi.logic";

/** 李四's personal AI state, as the fake client serves it. */
function fakeState(): LanGroupPersonalAiState {
  let state: LanGroupPersonalAiState | null = null;
  createFakeLanGroupClient().subscribePersonalAi((value) => {
    state = value;
  })();
  if (state === null) throw new Error("The fake client sent no personal AI state.");
  return state;
}

it("lists requests waiting for an answer apart from answered ones", () => {
  const state = fakeState();
  const [request] = state.requests;
  const accepted = { ...request!, decidedAt: "2026-12-04T02:00:00.000Z" };
  const running = { ...request!, status: "running" as const };
  expect(splitRequests(state.requests).pending).toEqual([request]);
  expect(splitRequests([accepted, running])).toEqual({ pending: [], recent: [accepted, running] });
});

it("adds and removes people who start work without asking, per group", () => {
  const { settings, knownMembers } = fakeState();
  const zhangsan = knownMembers.find((entry) => entry.name === "张三")!;
  expect(isAutoAccepted(settings, zhangsan)).toBe(false);
  const added = withAutoAccept(settings, zhangsan, true);
  expect(isAutoAccepted(added, zhangsan)).toBe(true);
  expect(withAutoAccept(added, zhangsan, true).autoAcceptFrom).toHaveLength(2);
  expect(isAutoAccepted(withAutoAccept(added, zhangsan, false), zhangsan)).toBe(false);
  // The same person in another group is someone else to the list.
  expect(isAutoAccepted(added, { ...zhangsan, groupId: "other" as LanGroupId })).toBe(false);
});

it("groups the people to pick from, keeping anyone already on the list", () => {
  const { settings, knownMembers } = fakeState();
  const stranger = {
    groupId: "group-other" as LanGroupId,
    memberId: "member-x" as LanGroupMemberId,
    name: "老周",
    groupName: "另一个群",
  };
  const groups = knownGroups(knownMembers, withAutoAccept(settings, stranger, true));
  expect(groups.map((group) => [group.groupName, group.members.map((m) => m.name)])).toEqual([
    ["导出改造小组", ["张三", "小王"]],
    ["另一个群", ["老周"]],
  ]);
});

it("saves quick edits one after another, each on top of the last", async () => {
  const { settings } = fakeState();
  const writes: Array<{ settings: typeof settings; done: () => void }> = [];
  const save = createSettingsSaver(
    (next: typeof settings) => new Promise<void>((done) => writes.push({ settings: next, done })),
  );
  const off = save(
    settings,
    (current) => ({ ...current, enabled: false }),
    () => {},
  );
  // The second edit starts from the server's old settings, before the first save answered.
  const project = save(
    settings,
    (current) => ({ ...current, projectId: "project-export" as ProjectId }),
    () => {},
  );
  await Promise.resolve();
  expect(writes).toHaveLength(1);
  writes[0]!.done();
  await off;
  expect(writes).toHaveLength(2);
  expect(writes[1]!.settings).toMatchObject({ enabled: false, projectId: "project-export" });
  writes[1]!.done();
  await project;
  // Once nothing is on its way, the next edit starts from what the server says again.
  void save(
    settings,
    (current) => current,
    () => {},
  );
  await Promise.resolve();
  expect(writes[2]!.settings).toEqual(settings);
});

it("changes one group's AI settings and keeps every other group and field", () => {
  const { settings } = fakeState();
  const here = "group-here" as LanGroupId;
  const there = "group-there" as LanGroupId;
  const lisi = "member-lisi" as LanGroupMemberId;
  expect(groupAiSettings(settings, here)).toEqual({
    groupId: here,
    projectId: null,
    modelSelection: null,
    requesterMayApprove: true,
    trustedDispatchers: [],
  });
  const withThere = withGroupAiSettings(settings, there, { requesterMayApprove: false });
  const next = withGroupAiSettings(
    withGroupAiSettings(withThere, here, { trustedDispatchers: [lisi] }),
    here,
    { requesterMayApprove: false },
  );
  expect(next.enabled).toBe(settings.enabled);
  expect(next.autoAcceptFrom).toEqual(settings.autoAcceptFrom);
  expect(next.groups).toEqual([
    { ...groupAiSettings(settings, there), requesterMayApprove: false },
    { ...groupAiSettings(settings, here), trustedDispatchers: [lisi], requesterMayApprove: false },
  ]);
});

it("takes a group's project and model from the group, then my defaults, then the project", () => {
  const group = "group-here" as LanGroupId;
  const mine = "project-mine" as ProjectId;
  const theirs = "project-group" as ProjectId;
  const sonnet = { instanceId: "claude", model: "sonnet" } as ModelSelection;
  const opus = { instanceId: "claude", model: "opus" } as ModelSelection;
  const bare = { ...fakeState().settings, projectId: null, modelSelection: null, groups: [] };
  expect(effectiveAiProject(bare, group)).toEqual({ projectId: null, source: null });
  expect(effectiveAiModel(bare, group)).toEqual({ selection: null, source: "project" });

  const defaults = { ...bare, projectId: mine, modelSelection: sonnet };
  expect(effectiveAiProject(defaults, group)).toEqual({ projectId: mine, source: "personal" });
  expect(effectiveAiModel(defaults, group)).toEqual({ selection: sonnet, source: "personal" });

  const own = withGroupAiSettings(defaults, group, { projectId: theirs, modelSelection: opus });
  expect(effectiveAiProject(own, group)).toEqual({ projectId: theirs, source: "group" });
  expect(effectiveAiModel(own, group)).toEqual({ selection: opus, source: "group" });
});
