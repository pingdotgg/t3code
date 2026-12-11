import { ProjectId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { lineageWithTitles, type LineageRow, type ThreadRelations } from "./detailsData.ts";

const row = (id: string, kind: LineageRow["kind"]): LineageRow => ({
  threadId: ThreadId.make(id),
  title: null,
  status: null,
  kind,
  group: "related",
  stop: null,
  workflow: null,
  agent: null,
  remote: null,
});

const relations: ThreadRelations = {
  projectId: ProjectId.make("project-1"),
  current: null,
  others: [],
  lineage: [row("fork", "fork"), row("transfer", "transfer"), row("agent", "subagent")],
  runningCount: 0,
  issues: [],
};

const ids = (shown: ThreadRelations) => shown.lineage.map((entry) => entry.threadId);

it("a transfer-only row waits for its title lookup, and rows it proves gone leave", () => {
  assert.deepStrictEqual(ids(lineageWithTitles(relations, new Map(), true)), ["fork", "agent"]);
  const answered = lineageWithTitles(
    relations,
    new Map([
      ["fork", ""],
      ["transfer", "Moved here"],
      ["agent", ""],
    ]),
    false,
  );
  assert.deepStrictEqual(ids(answered), ["transfer", "agent"]);
  assert.strictEqual(answered.lineage[0]?.title, "Moved here");
  // A lookup that failed answered nothing, so every row stays.
  assert.deepStrictEqual(ids(lineageWithTitles(relations, new Map(), false)), [
    "fork",
    "transfer",
    "agent",
  ]);
});
