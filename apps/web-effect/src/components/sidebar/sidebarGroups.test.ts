import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { collapseKey, sectionEntries, toggledCollapse } from "./sidebarGroups.ts";
import { partitionThreads, sidebarThreadOf } from "./sidebarLogic.ts";

const group = { id: "g1", name: "Launch" };
const thread = (id: string, extra: { pinned?: boolean; grouped?: boolean } = {}) =>
  sidebarThreadOf({
    id: ThreadId.make(id),
    environmentId: memoryEnvironmentId,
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
  assert.strictEqual(collapseKey("snoozed", "g1"), "group:snoozed:g1");
  assert.deepStrictEqual(toggledCollapse(toggledCollapse([], "g1"), "g1"), []);
});
