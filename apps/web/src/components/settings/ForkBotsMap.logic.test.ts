import { EnvironmentId, type ForkBot, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { BotThread } from "../Sidebar.forkBots.logic";
import {
  BOTS_MAP_NODE,
  botsMapEdgePath,
  botsMapNeighbors,
  buildBotsMap,
  layoutBotsMap,
} from "./ForkBotsMap.logic";

const bot = (id: string, rest: Partial<ForkBot> = {}): ForkBot => ({
  id,
  name: id,
  path: `/bots/${id}.md`,
  ...rest,
});

const report = (asks: number, status = "", due = false) => ({
  botReport: { asks, status, due, reportedAt: "2026-11-28T10:05:00.000Z" },
});

const thread = (botId: string, title: string, rest: Partial<BotThread> = {}): BotThread =>
  ({
    environmentId: EnvironmentId.make("env"),
    id: ThreadId.make(`${botId}:${title}`),
    title,
    botId,
    settledOverride: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    interactionMode: "default",
    runtime: null,
    lastVisitedAt: null,
    latestRun: null,
    ...rest,
  }) as BotThread;

describe("buildBotsMap", () => {
  const fleet = [
    bot("scheduler"),
    bot("cfo", { group: "Finance", lead: true, links: ["budget", "scheduler"] }),
    bot("budget", { group: "Finance", links: ["cfo", "scheduler"] }),
    bot("inbox", { group: "Chief of staff", links: ["scheduler", "retired"] }),
    bot("pluto", { links: ["inbox", "scheduler"] }),
  ];

  it("draws one edge per brief link to a known bot, and marks links into a hub", () => {
    const map = buildBotsMap(fleet, []);
    expect(map.hubIds).toEqual(["scheduler"]);
    expect(map.edges.map((edge) => `${edge.id}${edge.hub ? " (hub)" : ""}`)).toEqual([
      "cfo>budget",
      "cfo>scheduler (hub)",
      "budget>cfo",
      "budget>scheduler (hub)",
      "inbox>scheduler (hub)",
      "pluto>inbox",
      "pluto>scheduler (hub)",
    ]);
  });

  it("only calls a bot a hub when most of the fleet links to it", () => {
    const small = buildBotsMap(
      [
        bot("a", { links: ["scheduler"] }),
        bot("b", { links: ["scheduler"] }),
        bot("c"),
        bot("d"),
        bot("e"),
        bot("f"),
        bot("scheduler"),
      ],
      [],
    );
    expect(small.hubIds).toEqual([]);
  });

  it("clusters by group with the lead first, and the ungrouped last", () => {
    const map = buildBotsMap(fleet, []);
    expect(
      map.clusters.map((cluster) => [cluster.name, cluster.leadId, cluster.memberIds]),
    ).toEqual([
      ["Chief of staff", null, ["inbox"]],
      ["Finance", "cfo", ["cfo", "budget"]],
      [null, null, ["pluto", "scheduler"]],
    ]);
  });

  it("reads each bot's count and run from its own thread, not a settled helper", () => {
    const map = buildBotsMap(
      [bot("cfo")],
      [
        thread("cfo", "Old helper", { settledOverride: "settled", ...report(40) }),
        thread("cfo", "CFO", {
          ...report(3),
          latestRun: {
            runId: "run" as never,
            status: "completed",
            assistantMessageId: null,
            requestedAt: "2026-11-28T10:00:00.000Z",
            startedAt: "2026-11-28T10:00:00.000Z",
            completedAt: "2026-11-28T10:05:00.000Z",
          },
        }),
      ],
    );
    expect(map.nodes.get("cfo")).toMatchObject({
      count: 3,
      running: false,
      lastRunAt: "2026-11-28T10:05:00.000Z",
    });
  });
});

it("shows what the bot reported: its asks, whether one is due, and its status line", () => {
  const map = buildBotsMap(
    [bot("cfo"), bot("quiet")],
    [
      thread("cfo", "CFO · 3", report(5, "Chase tie-out off by $212", true)),
      thread("quiet", "Quiet", report(0)),
    ],
  );
  expect(map.nodes.get("cfo")).toMatchObject({
    count: 5,
    owed: 0,
    due: true,
    status: "Chase tie-out off by $212",
  });
  expect(map.nodes.get("quiet")).toMatchObject({ count: 0, due: false, status: null });
});

describe("botsMapNeighbors", () => {
  it("lights a bot's links in and out, and nothing else", () => {
    const { edges } = buildBotsMap(
      [
        bot("a", { links: ["b"] }),
        bot("b", { links: ["c"] }),
        bot("c"),
        bot("d", { links: ["c"] }),
      ],
      [],
    );
    const lit = botsMapNeighbors(edges, "b");
    expect([...lit.nodes].toSorted()).toEqual(["a", "b", "c"]);
    expect([...lit.edges].toSorted()).toEqual(["a>b", "b>c"]);
  });
});

describe("layoutBotsMap", () => {
  const clusters = buildBotsMap(
    [
      bot("lead", { group: "G", lead: true }),
      ...["m1", "m2", "m3", "m4"].map((id) => bot(id, { group: "G" })),
      bot("solo"),
    ],
    [],
  ).clusters;

  it("puts the lead alone above its members, inside its cluster", () => {
    const layout = layoutBotsMap(clusters, 900);
    const box = layout.clusters.get("group:G")!;
    const lead = layout.nodes.get("lead")!;
    const first = layout.nodes.get("m1")!;
    expect(lead.y).toBeLessThan(first.y);
    expect(lead.x + lead.width / 2).toBeCloseTo(box.x + box.width / 2);
    for (const id of ["lead", "m1", "m2", "m3", "m4"]) {
      const rect = layout.nodes.get(id)!;
      expect(rect.x).toBeGreaterThanOrEqual(box.x);
      expect(rect.x + rect.width).toBeLessThanOrEqual(box.x + box.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(box.y + box.height);
    }
  });

  it("lays a leadless group out as member rows under the group's name", () => {
    const fleet = buildBotsMap(
      ["doctor", "dreamer", "architect"].map((id) => bot(id, { group: "Fleet" })),
      [],
    ).clusters;
    expect(fleet).toEqual([
      {
        id: "group:Fleet",
        name: "Fleet",
        leadId: null,
        memberIds: ["architect", "doctor", "dreamer"],
      },
    ]);
    const layout = layoutBotsMap(fleet, 900);
    const box = layout.clusters.get("group:Fleet")!;
    const rows = new Set(["architect", "doctor", "dreamer"].map((id) => layout.nodes.get(id)!.y));
    expect([...rows]).toEqual([layoutBotsMap(clusters, 900).nodes.get("lead")!.y]);
    expect(box.height).toBeLessThan(layoutBotsMap(clusters, 900).clusters.get("group:G")!.height);
  });

  it("stacks clusters in one column, two bots across, on a phone", () => {
    const layout = layoutBotsMap(clusters, 375);
    const group = layout.clusters.get("group:G")!;
    const solo = layout.clusters.get("ungrouped")!;
    expect(solo.y).toBeGreaterThan(group.y);
    expect(layout.width).toBeLessThanOrEqual(BOTS_MAP_NODE.width * 2 + 40);
  });
});

describe("botsMapEdgePath", () => {
  it("runs from border to border, not centre to centre", () => {
    const path = botsMapEdgePath(
      { x: 0, y: 0, width: 100, height: 40 },
      { x: 300, y: 0, width: 100, height: 40 },
    );
    expect(path.startsWith("M100 20Q")).toBe(true);
    expect(path.endsWith(" 300 20")).toBe(true);
  });
});
