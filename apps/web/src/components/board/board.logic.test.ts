import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  BoardCardId,
  BoardColumnId,
  BoardId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type Board,
  type BoardCard,
  type BoardColumn,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { cardsByColumn, dropTarget, threadsForCard } from "./board.logic";

const projectId = ProjectId.make("project-1");

function column(id: string, position: number): BoardColumn {
  return {
    id: BoardColumnId.make(id),
    position,
    name: id,
    instruction: null,
    sessionMode: "new",
    trackerState: null,
    modelSelection: null,
    runtimeMode: null,
    interactionMode: null,
  };
}

function card(id: string, columnId: string, position: number, key = id): BoardCard {
  return {
    id: BoardCardId.make(id),
    columnId: BoardColumnId.make(columnId),
    position,
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "owner/repo",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/owner/repo/issues/${key}`,
    lastError: null,
    pendingMove: null,
    sessions: [],
  };
}

const board = (cards: ReadonlyArray<BoardCard>): Board => ({
  id: BoardId.make("board-1"),
  projectId,
  columns: [column("todo", 0), column("doing", 1), column("empty", 2)],
  cards,
});

function shell(
  id: string,
  options: { projectId?: string; issueKey?: string; createdAt: string },
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: ProjectId.make(options.projectId ?? "project-1"),
    createdAt: options.createdAt,
    issues:
      options.issueKey === undefined
        ? []
        : [
            {
              tracker: IssueTrackerKind.make("github"),
              host: "GitHub.com",
              scope: "Owner/Repo",
              key: options.issueKey,
              projectId: ProjectId.make(options.projectId ?? "project-1"),
              url: "https://github.com/owner/repo/issues/1",
              source: "user",
              linkedAt: options.createdAt,
              displayKey: `#${options.issueKey}`,
              title: "Issue",
            },
          ],
  } as unknown as EnvironmentThreadShell;
}

describe("cardsByColumn", () => {
  it("cardsByColumn sorts by position", () => {
    const grouped = cardsByColumn(
      board([card("b", "todo", 1), card("c", "doing", 0), card("a", "todo", 0)]),
    );
    expect(grouped.get(BoardColumnId.make("todo"))?.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(grouped.get(BoardColumnId.make("doing"))?.map((entry) => entry.id)).toEqual(["c"]);
    expect(grouped.get(BoardColumnId.make("empty"))).toEqual([]);
  });
});

describe("threadsForCard", () => {
  it("threadsForCard matches by issue key and ignores other projects", () => {
    const shells = [
      shell("older", { issueKey: "1", createdAt: "2026-12-01T00:00:00.000Z" }),
      shell("other-issue", { issueKey: "2", createdAt: "2026-12-02T00:00:00.000Z" }),
      shell("other-project", {
        projectId: "project-2",
        issueKey: "1",
        createdAt: "2026-12-03T00:00:00.000Z",
      }),
      shell("unlinked", { createdAt: "2026-12-04T00:00:00.000Z" }),
      shell("newer", { issueKey: "1", createdAt: "2026-12-05T00:00:00.000Z" }),
    ];
    expect(
      threadsForCard(card("card", "todo", 0, "1"), shells, projectId).map((thread) => thread.id),
    ).toEqual(["newer", "older"]);
  });
});

describe("dropTarget", () => {
  const cards = [card("a", "todo", 0), card("b", "todo", 1), card("c", "doing", 0)];

  it("dropTarget over empty column returns index 0", () => {
    expect(dropTarget(board(cards), "a", "empty")).toEqual({ columnId: "empty", position: 0 });
  });

  it("over a card of another column takes that card's index", () => {
    expect(dropTarget(board(cards), "a", "c")).toEqual({ columnId: "doing", position: 0 });
  });

  it("over a card of the same column takes its index in the full column", () => {
    expect(dropTarget(board(cards), "a", "b")).toEqual({ columnId: "todo", position: 1 });
  });

  it("over a non-empty column appends", () => {
    expect(dropTarget(board(cards), "a", "doing")).toEqual({ columnId: "doing", position: 1 });
  });

  it("over itself or nothing known is no move", () => {
    expect(dropTarget(board(cards), "a", "a")).toBeNull();
    expect(dropTarget(board(cards), "a", "missing")).toBeNull();
  });
});
