import { describe, expect, it } from "@effect/vitest";
import { rowAgentRunMessage } from "./rowRunMessage.ts";

const base = {
  label: "Triage",
  rowTitle: "Crash on save",
  databaseTitle: "Bugs",
  prompt: "  Set Severity and add repro steps  ",
  lines: ["- Status: Open", "- Points: 3"],
  environmentId: "env_1",
  databaseId: "db_1",
  dataSourceId: "ds_1",
  pageId: "page_1",
};
const BODY =
  "Use the Spaces tools: change this row's properties with t2_spaces_databases_rows_update (property and option ids come from t2_spaces_databases_get) and its body with t2_spaces_blocks_read and t2_spaces_blocks_apply, only as the request needs. Do not create other rows. When you are done, say in one or two sentences what you changed.";

describe("rowAgentRunMessage", () => {
  it("states the request, the row properties and the ids", () => {
    expect(rowAgentRunMessage(base)).toBe(
      [
        'You were asked to run "Triage" on the row "Crash on save" of the Spaces database "Bugs".',
        "Request: Set Severity and add repro steps",
        "Row properties:",
        "- Status: Open",
        "- Points: 3",
        "The row's body is attached as page context.",
        BODY,
        "environmentId: env_1 · databaseId: db_1 · dataSourceId: ds_1 · pageId: page_1",
      ].join("\n"),
    );
  });

  it("falls back for missing label, titles and properties", () => {
    const text = rowAgentRunMessage({
      ...base,
      label: undefined,
      rowTitle: "",
      databaseTitle: "",
      lines: [],
    });
    expect(text.split("\n").slice(0, 4)).toEqual([
      'You were asked to run "Run agent" on the row "Untitled" of the Spaces database "Untitled database".',
      "Request: Set Severity and add repro steps",
      "Row properties:",
      "(none)",
    ]);
  });
});
