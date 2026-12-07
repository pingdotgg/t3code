import { describe, expect, it } from "vite-plus/test";

import { parseCardUpdate, parseKanbanOps, replyProse } from "./kanbanAssistant.logic";

const reply = (body: string) => `Done, I moved it.\n\n\`\`\`kanban-ops\n${body}\n\`\`\``;

describe("board assistant replies", () => {
  it("keeps valid operations and says why the others were refused", () => {
    const { ops, errors } = parseKanbanOps(
      reply(
        JSON.stringify([
          { op: "move_card", cardId: "card:1", column: "waiting" },
          { op: "move_card", cardId: "card:1", column: "nowhere" },
          { op: "add_card", title: "Fix login", trelloUrl: "javascript:alert(1)" },
          { op: "delete_everything" },
        ]),
      ),
    );
    expect(ops).toEqual([
      { op: "move_card", cardId: "card:1", column: "waiting" },
      {
        op: "add_card",
        title: "Fix login",
        notes: "",
        column: "backlog",
        trelloUrl: null,
        mergeRequestUrl: null,
      },
    ]);
    expect(errors).toHaveLength(2);
  });

  it("reads nothing from a reply without a block, and flags a broken one", () => {
    expect(parseKanbanOps("Nothing to change.")).toEqual({ ops: [], errors: [] });
    expect(parseKanbanOps(reply("[{")).errors).toHaveLength(1);
  });

  it("shows the reply without its blocks", () => {
    expect(replyProse(reply("[]"))).toBe("Done, I moved it.");
  });

  it("reads a card's proposed title and description", () => {
    expect(
      parseCardUpdate('Better:\n```card-update\n{"title":" Fix login ","notes":"Steps"}\n```'),
    ).toEqual({ title: "Fix login", notes: "Steps" });
    expect(parseCardUpdate("No change.")).toBeNull();
  });
});
