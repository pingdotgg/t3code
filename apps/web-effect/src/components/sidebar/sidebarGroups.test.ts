import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { collapseKey, groupIconsOf, sectionEntries, toggledCollapse } from "./sidebarGroups.ts";
import { partitionThreads, sidebarThreadOf } from "./sidebarLogic.ts";

const group = { id: "g1", name: "Launch" };
const thread = (id: string, extra: { pinned?: boolean; grouped?: boolean } = {}) =>
  sidebarThreadOf({
    id: ThreadId.make(id),
    environmentId: LOCAL_ENVIRONMENT_ID,
    projectId: ProjectId.make("app"),
    title: id,
    status: "idle",
    provider: ProviderInstanceId.make("codex"),
    model: "m",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: null,
    updatedAt: `2026-12-01T12:0${id.length}:00.000Z`,
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
    ...(extra.pinned ? { pinned: true } : {}),
    ...(extra.grouped ? { group } : {}),
  });

it("lists a group's members together under one heading, as apps/web (#51000)", () => {
  const a = thread("a", { grouped: true });
  const c = thread("ccc", { grouped: true });
  const partition = partitionThreads({
    threads: [a, thread("bb"), c],
    projectScope: [],
    workingShelf: false,
    now: "2026-12-02T12:00:00.000Z",
  });
  const shape = (collapsed: ReadonlyArray<string>, selected: typeof a.ref | null) =>
    sectionEntries(partition.active, "active", collapsed, selected)
      .map((entry) =>
        entry._tag === "heading"
          ? `# ${entry.group.name} ${entry.members.length}`
          : `${entry.thread.title}${entry.outline === null ? "" : entry.outline.last ? " └" : " ├"}`,
      )
      .filter((row) => row !== "bb");
  // Wherever the group sorts, its members follow its heading.
  const members = partition.active.filter((row) => row.group !== undefined).map((row) => row.title);
  assert.deepStrictEqual(shape([], null), ["# Launch 2", `${members[0]} ├`, `${members[1]} └`]);
  // Collapsed, the group keeps only the open thread's row.
  assert.deepStrictEqual(shape([collapseKey("active", "g1")], c.ref), ["# Launch 2", "ccc └"]);
});

it("a pinned member keeps its group in Pinned, and Pinned and Active share a collapse key", () => {
  const partition = partitionThreads({
    threads: [thread("a", { grouped: true, pinned: true }), thread("bb", { grouped: true })],
    projectScope: [],
    workingShelf: false,
    now: "2026-12-02T12:00:00.000Z",
  });
  assert.deepStrictEqual(
    partition.pinned.map((row) => row.title),
    ["a", "bb"],
  );
  assert.strictEqual(collapseKey("pinned", "g1"), collapseKey("active", "g1"));
  assert.strictEqual(collapseKey("snoozed", "g1"), "snoozed:g1");
  assert.deepStrictEqual(toggledCollapse(toggledCollapse([], "g1"), "g1"), []);
});

it("snoozed and settled groups start collapsed until toggled open, as apps/web (#51376)", () => {
  const members = [thread("a", { grouped: true }), thread("bb", { grouped: true })];
  const collapsedIn = (section: "snoozed" | "settled" | "active", stored: ReadonlyArray<string>) =>
    sectionEntries(members, section, stored, null).flatMap((entry) =>
      entry._tag === "heading" ? [entry.collapsed] : [],
    );
  assert.deepStrictEqual(collapsedIn("snoozed", []), [true]);
  assert.deepStrictEqual(collapsedIn("settled", []), [true]);
  assert.deepStrictEqual(collapsedIn("active", []), [false]);
  assert.deepStrictEqual(collapsedIn("snoozed", [collapseKey("snoozed", "g1")]), [false]);
  // A key saved before groups started collapsed there no longer flips one.
  assert.deepStrictEqual(collapsedIn("snoozed", ["group:snoozed:g1"]), [true]);
});

it("a snoozed group's heading shows the wake time its members share, as apps/web (#51000)", () => {
  const at = "2026-12-03T09:00:00.000Z";
  const snoozed = (id: string, snoozedUntil: string) => ({
    ...thread(id, { grouped: true }),
    snoozedUntil,
  });
  const wakeOf = (members: ReadonlyArray<ReturnType<typeof snoozed>>) =>
    sectionEntries(members, "snoozed", [collapseKey("snoozed", "g1")], null).map((entry) =>
      entry._tag === "heading" ? entry.sharedWakeAt : entry.outline?.sharedWake,
    );
  assert.deepStrictEqual(wakeOf([snoozed("a", at), snoozed("bb", at)]), [at, true, true]);
  assert.deepStrictEqual(wakeOf([snoozed("a", at), snoozed("bb", "2026-12-04T09:00:00.000Z")]), [
    null,
    false,
    false,
  ]);
});

it("a heading shows its group's icon from any loaded member and tints its rows by its color, as apps/web (#51385)", () => {
  const icon = { kind: "lucide", name: "rocket", color: "blue" } as const;
  const a = thread("a", { grouped: true });
  const elsewhere = { ...thread("ccc"), group: { ...group, icon } };
  const entries = sectionEntries([a], "active", [], null, [a], groupIconsOf([a, elsewhere]));
  const heading = entries.find((entry) => entry._tag === "heading");
  const member = entries.find((entry) => entry._tag === "thread");
  assert.deepStrictEqual(heading?._tag === "heading" ? heading.group.icon : null, icon);
  assert.strictEqual(member?._tag === "thread" ? member.outline?.tint : undefined, "blue");
  const emoji = groupIconsOf([{ ...a, group: { ...group, icon: { kind: "emoji", emoji: "🚀" } } }]);
  const plain = sectionEntries([a], "active", [], null, [a], emoji).find(
    (entry) => entry._tag === "thread",
  );
  assert.isNull(plain?._tag === "thread" ? plain.outline?.tint : undefined);
});
