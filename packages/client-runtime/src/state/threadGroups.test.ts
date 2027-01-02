import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { groupThreadsForNewCaptain, moveThreadsWithOneUndo } from "./captain.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { createThreadGroupDestinationsCache, threadGroupDestinations } from "./threadGroups.ts";

describe("threadGroupDestinations", () => {
  it("offers a new thread only where one can start, and names machines when they differ", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const offline = EnvironmentId.make("offline");
    const web = ProjectId.make("web");
    const destinations = (members: ReadonlyArray<readonly [EnvironmentId, string]>) =>
      threadGroupDestinations({
        members: members.map(([environmentId, projectId]) => ({
          environmentId,
          projectId: ProjectId.make(projectId),
        })),
        // The offline machine and the archived project take no new thread.
        projectLabel: ({ environmentId, projectId }) =>
          environmentId === offline || projectId === "archived" ? null : `Project ${projectId}`,
        environmentLabel: (environmentId) => `Machine ${environmentId}`,
      });

    // One place to start: the menu item opens its draft with no submenu.
    expect(
      destinations([
        [local, "web"],
        [local, "web"],
        [offline, "web"],
        [local, "archived"],
      ]),
    ).toEqual([
      {
        projectRef: { environmentId: local, projectId: web },
        projectLabel: "Project web",
        environmentLabel: null,
      },
    ]);
    expect(
      destinations([
        [local, "web"],
        [remote, "web"],
      ]).map((destination) => `${destination.projectLabel} on ${destination.environmentLabel}`),
    ).toEqual(["Project web on Machine local", "Project web on Machine remote"]);
  });

  it("keeps a group's destinations while they stay the same", () => {
    const local = EnvironmentId.make("local");
    const member = (groupId: string, projectId: string, archivedAt: string | null = null) => ({
      group: { id: groupId, name: groupId },
      archivedAt,
      environmentId: local,
      projectId: ProjectId.make(projectId),
    });
    const read = createThreadGroupDestinationsCache();
    const options = {
      projectLabel: ({ projectId }: { projectId: string }) => `Project ${projectId}`,
      environmentLabel: () => null,
    };
    const first = read({ ...options, threads: [member("A", "web"), member("B", "api")] });
    // A new member in an existing project, and a change to another group, keep A's array.
    const second = read({
      ...options,
      threads: [member("A", "web"), member("A", "web"), member("B", "docs")],
    });
    expect(second("A")).toBe(first("A"));
    expect(second("B").map((destination) => destination.projectLabel)).toEqual(["Project docs"]);
    // Archived members offer no destination.
    expect(read({ ...options, threads: [member("A", "web", "2026-01-01")] })("A")).toEqual([]);
  });
});

it("offers a new captain only the threads under its group heading that it can take", () => {
  const now = "2026-04-10T12:00:00.000Z";
  const member = (id: string, fields: Partial<EnvironmentThreadShell> = {}) =>
    ({
      id: ThreadId.make(id),
      environmentId: EnvironmentId.make("local"),
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      group: { id: "launch", name: "Launch" },
      archivedAt: null,
      settledOverride: null,
      ...fields,
    }) as EnvironmentThreadShell;
  const lead = member("lead");
  const settled = member("settled", { settledOverride: "settled" });
  const threads = [
    lead,
    member("sibling"),
    settled,
    member("settled-too", { settledOverride: "settled" }),
    member("snoozed", { snoozedUntil: "2026-04-11T00:00:00.000Z" }),
    member("remote", { environmentId: EnvironmentId.make("remote") }),
    member("captain", { captain: { promotedAt: now } }),
    member("elsewhere", { group: { id: "other", name: "Other" } }),
  ];
  const offered = (thread: EnvironmentThreadShell, ...claims: string[]) =>
    groupThreadsForNewCaptain(
      thread,
      threads,
      now,
      new Set(claims.map((id) => EnvironmentId.make(id))),
    ).map(({ id }) => id);
  expect(offered(lead)).toEqual(["sibling"]);
  expect(offered(settled)).toEqual([]);
  // Another machine's threads come along once both can hand one over.
  expect(offered(lead, "local")).toEqual(["sibling"]);
  expect(offered(lead, "local", "remote")).toEqual(["sibling", "remote"]);
});

it("undoes every thread of a group that moved to a captain, and alerts once", async () => {
  const environmentId = EnvironmentId.make("local");
  const refs = ["a", "b", "c", "d"].map((id) => ({ environmentId, threadId: ThreadId.make(id) }));
  const sent: string[] = [];
  const alerts: string[] = [];
  let undo = async () => {};
  await moveThreadsWithOneUndo(
    refs,
    { to: { environmentId, threadId: ThreadId.make("captain") } },
    {
      moves: {
        assign: async ({ threadId }, move) => {
          if (threadId === "c" || threadId === "d") {
            return AsyncResult.failure(Cause.fail(new Error("refused")));
          }
          sent.push(`${"to" in move ? "to" : "from"} ${threadId}`);
          return AsyncResult.success(undefined);
        },
        moveLinked: () => Promise.reject(new Error("all on one machine")),
        claimOf: () => undefined,
        offerLink: () => Promise.reject(new Error("all on one machine")),
      },
      alert: (_title, message) => alerts.push(message),
      showUndo: (notice) => {
        undo = async () => {
          notice.claim.finish();
          await notice.undo();
        };
      },
    },
    mSource,
  );
  await undo();
  expect(sent).toEqual(["to a", "to b", "from a", "from b"]);
  expect(alerts).toEqual(["refused"]);
});
