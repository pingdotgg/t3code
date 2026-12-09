/**
 * Shapes verified 2026-12-04 against a live organization, read-only: `core/teams` (7.1-preview),
 * `work/boards` and `work/columns` (7.1) through `az devops invoke`.
 */
import { describe, expect, it } from "vite-plus/test";
import * as Result from "effect/Result";

import {
  BOARD_TEAM_LIMIT,
  boardColumns,
  boardTeams,
  requirementBoard,
  workflowCategory,
} from "./azureDevOpsBoard.ts";

const success = <A>(result: Result.Result<A, unknown>) => {
  if (!Result.isSuccess(result)) throw new Error("expected a decoded value");
  return result.success;
};

describe("azureDevOpsBoard", () => {
  it("keeps team names in Azure's order, bounded", () => {
    const value = Array.from({ length: BOARD_TEAM_LIMIT + 3 }, (_, index) => ({
      id: `t${index}`,
      name: index === 1 ? "  " : `Team ${index}`,
    }));
    const teams = success(boardTeams({ value }));
    expect(teams[0]).toBe("Team 0");
    expect(teams).not.toContain("");
    expect(teams).toHaveLength(BOARD_TEAM_LIMIT);
  });

  it("picks the requirement board over the portfolio boards", () => {
    const boards = (names: string[]) => ({
      value: names.map((name) => ({ id: `${name}-id`, name })),
    });
    expect(success(requirementBoard(boards(["Epics", "Features", "Stories"])))).toBe("Stories");
    expect(success(requirementBoard(boards(["Features", "Backlog items"])))).toBe("Backlog items");
    expect(success(requirementBoard(boards(["Epics", "Custom"])))).toBe("Custom");
    expect(success(requirementBoard(boards(["Epics"])))).toBe("Epics");
    expect(success(requirementBoard(boards([])))).toBeNull();
  });

  it("reads columns left to right with their kind and state mappings", () => {
    const columns = success(
      boardColumns({
        value: [
          { name: "To Do", columnType: "incoming", stateMappings: { "User Story": "New" } },
          {
            name: "Code Review",
            columnType: "inProgress",
            stateMappings: { "User Story": "Active", Bug: " Active " },
          },
          { name: "Closed", columnType: "outgoing", stateMappings: null },
          { name: " ", columnType: "inProgress" },
          { name: "Odd", columnType: "somethingNew" },
        ],
      }),
    );
    expect(columns).toEqual([
      { name: "To Do", kind: "incoming", stateMappings: { "User Story": "New" } },
      {
        name: "Code Review",
        kind: "in-progress",
        stateMappings: { "User Story": "Active", Bug: "Active" },
      },
      { name: "Closed", kind: "outgoing", stateMappings: {} },
      { name: "Odd", kind: "in-progress", stateMappings: {} },
    ]);
  });

  it("fails on an answer that is not a list", () => {
    expect(Result.isSuccess(boardColumns({ columns: [] }))).toBe(false);
  });

  it("maps Azure's state categories", () => {
    expect(workflowCategory("Proposed")).toBe("proposed");
    expect(workflowCategory("InProgress")).toBe("in-progress");
    expect(workflowCategory("Resolved")).toBe("resolved");
    expect(workflowCategory("Completed")).toBe("completed");
    expect(workflowCategory("Removed")).toBe("removed");
    expect(workflowCategory("Whatever")).toBe("in-progress");
  });
});
