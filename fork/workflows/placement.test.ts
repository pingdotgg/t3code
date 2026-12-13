// Where a bot's run goes (fork/workflows/BOTS.md, "Placement"): a record's pin and platform, and `placeBot`'s rule, a
// pure function every run calls once. Hard filters first, each with its reason, then the room a machine has.
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { placeBot, readBot } from "./lib/bot.mjs";

const record = {
  project: "/repos/app",
  agent: { instanceId: "ia", model: "model", ceiling: true },
  instructions: "Keep the docs right.",
};

const bot = (extra: Record<string, unknown> = {}) => {
  const { bot: read, problems } = readBot("docs", { ...record, ...extra });
  NodeAssert.deepEqual(problems, []);
  return read!;
};

type Candidate = Parameters<typeof placeBot>[1][number];

/** A machine's room: free memory, cores, how busy they are, free disk, and any pressured axes. */
const room = (
  memoryAvailableGb: number,
  cpuCount: number,
  cpuUsedPercent: number,
  diskFreeGb: number,
  pressured: Partial<Record<"memory" | "cpu" | "io" | "disk", string>> = {},
) => ({
  pressure: { memory: "none", cpu: "none", io: "none", disk: "none", ...pressured },
  memoryAvailableGb,
  cpuCount,
  cpuUsedPercent,
  diskFreeGb,
});
const big = room(99, 99, 0, 999);
/** A machine that has everything a bot can ask of it, and some room. */
const machine = (id: string, extra: Partial<Candidate> = {}): Candidate => ({
  machine: id,
  label: id,
  here: id === "here",
  reachable: true,
  platform: { os: "linux" },
  capabilities: { launchToolScope: true, linkThreadUsage: true },
  hasProject: true,
  hasAgent: true,
  room: room(8, 8, 50, 100),
  ...extra,
});

const verdicts = (placed: ReturnType<typeof placeBot>) =>
  Object.fromEntries(placed.considered.map((row) => [row.machine, row.verdict]));

NodeTest.test("a record's pin and platform are read, and an old record has neither", () => {
  NodeAssert.equal("machine" in bot(), false);
  NodeAssert.equal("runsOn" in bot(), false);
  NodeAssert.deepEqual(
    {
      machine: bot({ machine: "environment-mac" }).machine,
      runsOn: bot({ runsOn: "macos" }).runsOn,
    },
    { machine: "environment-mac", runsOn: "macos" },
  );
  NodeAssert.equal(bot({ machine: "here" }).machine, "here");
  for (const [extra, problem] of [
    [{ machine: "" }, "machine is"],
    [{ machine: 7 }, "machine is"],
    [{ runsOn: "windows" }, "runsOn is"],
  ] as const) {
    const { bot: read, problems } = readBot("docs", { ...record, ...extra });
    NodeAssert.equal(read, null);
    NodeAssert.ok(
      problems.some((text) => text.startsWith(problem)),
      problems.join("; "),
    );
  }
});

NodeTest.test("auto picks the machine with the most room, and here on a tie", () => {
  const ultra = machine("environment-ultra", {
    label: "Ultra",
    room: room(54, 32, 10, 400),
  });
  const placed = placeBot(bot(), [machine("here"), ultra]);
  NodeAssert.equal("refused" in placed, false);
  NodeAssert.equal(placed.machine, "environment-ultra");
  NodeAssert.match(placed.reason, /Ultra/u);
  NodeAssert.match(placed.reason, /54 GB/u);
  // The same room: no hop.
  NodeAssert.equal(placeBot(bot(), [machine("environment-b"), machine("here")]).machine, "here");
  // Elevated pressure counts before free memory.
  const busy = machine("environment-busy", { room: room(100, 64, 0, 400, { memory: "elevated" }) });
  NodeAssert.equal(placeBot(bot(), [busy, machine("here")]).machine, "here");
  // Several qualify: the reason names the room that chose it.
  NodeAssert.match(
    placeBot(bot(), [machine("here"), machine("environment-b", { room: room(30, 8, 0, 100) })])
      .reason!,
    /most room: 30 GB of memory free/u,
  );
  // Free memory ties: idle cores decide.
  const cores = machine("environment-cores", { room: room(8, 32, 50, 100) });
  NodeAssert.equal(placeBot(bot(), [machine("here"), cores]).machine, "environment-cores");
});

NodeTest.test("each hard filter refuses a machine with its reason", () => {
  const cases: ReadonlyArray<readonly [Partial<Candidate>, RegExp]> = [
    [{ reachable: false }, /not reachable/u],
    // Why, when the reading of it says.
    [{ reachable: false, unreachable: "timed out" }, /^not reachable \(timed out\)$/u],
    [{ hasProject: false }, /doesn't have the project/u],
    [{ hasAgent: false }, /doesn't have agent "ia"/u],
    [{ room: room(1, 8, 99, 100, { memory: "severe" }) }, /memory pressure is severe/u],
    [{ room: room(8, 8, 0, 100, { disk: "severe" }) }, /disk pressure is severe/u],
    [{ room: room(8, 8, 0, 4) }, /4 GB of disk free/u],
  ];
  for (const [extra, reason] of cases) {
    const placed = placeBot(bot(), [machine("environment-b", extra), machine("here")]);
    NodeAssert.equal(placed.machine, "here");
    NodeAssert.match(verdicts(placed)["environment-b"]!, reason);
  }
});

NodeTest.test(
  "a linked machine whose room can't be read isn't sent auto work; here, or a pin, still is",
  () => {
    for (const unread of [null, { ...room(64, 32, 0, 100), diskFreeGb: null }]) {
      const b = machine("environment-b", { room: unread });
      const placed = placeBot(bot(), [b, machine("here")]);
      NodeAssert.equal(placed.machine, "here");
      NodeAssert.match(verdicts(placed)["environment-b"]!, /room can't be read/u);
      // Pinned there, it's the owner's choice.
      NodeAssert.equal(
        placeBot(bot({ machine: "environment-b" }), [b, machine("here")]).machine,
        "environment-b",
      );
    }
    // Here's own room unread: it still takes the run, and says why.
    const alone = placeBot(bot(), [machine("here", { room: null })]);
    NodeAssert.equal(alone.machine, "here");
    NodeAssert.match(alone.reason!, /the only machine that qualifies/u);
  },
);

NodeTest.test(
  "runsOn takes only a machine of that platform, and one whose platform is known",
  () => {
    const mac = machine("environment-mac", { label: "Mac", platform: { os: "darwin" } });
    const placed = placeBot(bot({ runsOn: "macos" }), [
      machine("here"),
      mac,
      machine("environment-x", { platform: null }),
    ]);
    NodeAssert.equal(placed.machine, "environment-mac");
    NodeAssert.match(verdicts(placed).here!, /not macOS/u);
    NodeAssert.match(verdicts(placed)["environment-x"]!, /platform isn't known/u);
    NodeAssert.equal(placeBot(bot({ runsOn: "linux" }), [mac, machine("here")]).machine, "here");
  },
);

NodeTest.test(
  "a walled bot goes only where its wall holds, and a capped one only where its spend is counted",
  () => {
    const walled = bot({ tools: { mcp: ["github"] } });
    const noWall = machine("environment-b", {
      capabilities: { launchToolScope: false, linkThreadUsage: true },
      room: big,
    });
    const walledPlaced = placeBot(walled, [noWall, machine("here")]);
    NodeAssert.equal(walledPlaced.machine, "here");
    NodeAssert.match(verdicts(walledPlaced)["environment-b"]!, /can't hold the bot's MCP wall/u);
    // Without a wall, the same machine is the roomiest.
    NodeAssert.equal(placeBot(bot(), [noWall, machine("here")]).machine, "environment-b");
    const noUsage = machine("environment-b", {
      capabilities: { launchToolScope: true, linkThreadUsage: false },
      room: big,
    });
    const capped = placeBot(bot(), [noUsage, machine("here")]);
    NodeAssert.equal(capped.machine, "here");
    NodeAssert.match(verdicts(capped)["environment-b"]!, /can't count the task's spend/u);
    // A task with no cap of its own has none to count.
    const uncapped = bot({ budget: { taskUsd: "none" } });
    NodeAssert.equal(placeBot(uncapped, [noUsage, machine("here")]).machine, "environment-b");
    // Here holds both, whatever its links say of other machines.
    NodeAssert.equal(
      placeBot(walled, [
        machine("here", { capabilities: { launchToolScope: false, linkThreadUsage: false } }),
      ]).machine,
      "here",
    );
  },
);

NodeTest.test(
  "a pull request is delivered from another machine only once that's on, pinned, unwalled and acknowledged; a branch never",
  () => {
    const roomier = machine("environment-b", { room: big });
    const on = { linkedDelivery: true };
    const pr = bot({ deliver: "pr", machine: "environment-b", pushFrom: "environment-b" });
    // Until linked delivery is on, only here.
    const off = placeBot(pr, [roomier, machine("here")]);
    NodeAssert.ok("refused" in off);
    NodeAssert.match(off.refused!, /only from here/u);
    // On: pinned, unwalled, its pushFrom naming that machine, it goes there.
    NodeAssert.equal(placeBot(pr, [roomier, machine("here")], on).machine, "environment-b");
    // Placement checks pushFrom itself too, whatever reaches it.
    const unacknowledged = { ...pr, pushFrom: undefined };
    const unacked = placeBot(unacknowledged, [roomier, machine("here")], on);
    NodeAssert.ok("refused" in unacked);
    NodeAssert.match(unacked.refused!, /only when its record's pushFrom names it/u);
    // Auto keeps a pull request here.
    const auto = placeBot(bot({ deliver: "pr" }), [roomier, machine("here")], on);
    NodeAssert.equal(auto.machine, "here");
    NodeAssert.match(verdicts(auto)["environment-b"]!, /only when pinned/u);
    // A walled bot never pushes from another machine.
    const walled = { ...pr, tools: { mcp: ["github"] } };
    const refused = placeBot(walled, [roomier, machine("here")], on);
    NodeAssert.ok("refused" in refused);
    NodeAssert.match(
      refused.refused!,
      /walled bot delivers a branch or pull request only from here/u,
    );
    // A branch is pushed only from here, even pinned and on.
    const branch = bot({ deliver: "branch", machine: "environment-b" });
    const kept = placeBot(branch, [roomier, machine("here")], on);
    NodeAssert.ok("refused" in kept);
    NodeAssert.match(kept.refused!, /delivers a branch only from here/u);
    NodeAssert.equal(
      placeBot(bot({ deliver: "branch" }), [roomier, machine("here")], on).machine,
      "here",
    );
    // An answer goes where there's room.
    NodeAssert.equal(
      placeBot(bot({ deliver: "answer" }), [roomier, machine("here")]).machine,
      "environment-b",
    );
  },
);

NodeTest.test("a pinned pull request names its machine in pushFrom, whose accounts push it", () => {
  const pr = { ...record, deliver: "pr", machine: "environment-b" };
  for (const [extra, problem] of [
    [{}, /pushFrom/u],
    [{ pushFrom: "environment-c" }, /pushFrom/u],
    [{ pushFrom: "" }, /pushFrom is/u],
  ] as const) {
    const { bot: read, problems } = readBot("docs", { ...pr, ...extra });
    NodeAssert.equal(read, null);
    NodeAssert.ok(
      problems.some((text) => problem.test(text)),
      problems.join("; "),
    );
  }
  NodeAssert.equal(bot({ ...pr, pushFrom: "environment-b" }).pushFrom, "environment-b");
  // Pinned here, or delivering an answer, it pushes nothing from another machine: no pushFrom needed.
  bot({ deliver: "pr", machine: "here" });
  bot({ machine: "environment-b" });
  // A pushFrom naming a machine the bot isn't pinned to is refused too.
  const { problems } = readBot("docs", { ...record, pushFrom: "environment-b" });
  NodeAssert.ok(problems.some((text) => /pushFrom/u.test(text)));
});

NodeTest.test(
  "a pinned bot runs only there: refused with the reason when it doesn't qualify or isn't linked",
  () => {
    const pinned = bot({ machine: "environment-mac" });
    const mac = machine("environment-mac", { label: "Mac" });
    NodeAssert.equal(placeBot(pinned, [machine("here"), mac]).machine, "environment-mac");
    // Pinned beats room.
    const roomier = machine("environment-b", {
      room: big,
    });
    NodeAssert.equal(placeBot(pinned, [roomier, mac, machine("here")]).machine, "environment-mac");
    const down = placeBot(pinned, [machine("here"), { ...mac, reachable: false }]);
    NodeAssert.ok("refused" in down);
    NodeAssert.match(down.refused, /pinned to Mac/u);
    NodeAssert.match(down.refused, /not reachable/u);
    const gone = placeBot(pinned, [machine("here")]);
    NodeAssert.ok("refused" in gone);
    NodeAssert.match(gone.refused, /machine no longer linked/u);
    NodeAssert.equal(
      placeBot(bot({ machine: "here" }), [roomier, machine("here")]).machine,
      "here",
    );
  },
);

NodeTest.test(
  "when no machine qualifies the run is refused, one reason a machine, never sent here anyway",
  () => {
    const placed = placeBot(bot({ runsOn: "macos" }), [
      machine("here"),
      machine("environment-ultra", {
        label: "Ultra",
        hasProject: false,
        platform: { os: "darwin" },
      }),
    ]);
    NodeAssert.ok("refused" in placed);
    NodeAssert.match(placed.refused, /no machine qualifies/u);
    NodeAssert.match(placed.refused, /here: .*not macOS/u);
    NodeAssert.match(placed.refused, /Ultra: .*doesn't have the project/u);
    NodeAssert.equal(placed.considered.length, 2);
  },
);
