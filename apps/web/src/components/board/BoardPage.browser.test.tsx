import { RegistryContext } from "@effect/atom-react";
import {
  BoardCardId,
  BoardColumnId,
  BoardId,
  BoardMoveId,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type Board,
  type BoardCard,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const backlogId = BoardColumnId.make("column:backlog");
const progressId = BoardColumnId.make("column:progress");
const moveId = BoardMoveId.make("move:1");

function card(id: string, columnId: BoardColumnId, key: string, lastError: string | null) {
  return {
    id: BoardCardId.make(id),
    columnId,
    position: 0,
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "owner/repo",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key} title`,
    url: `https://github.com/owner/repo/issues/${key}`,
    lastError,
    pendingMove: null,
    sessions: [],
  } satisfies BoardCard;
}

const board: Board = {
  id: BoardId.make("board-1"),
  projectId,
  columns: [
    {
      id: backlogId,
      position: 0,
      name: "Backlog",
      instruction: null,
      sessionMode: "new",
      trackerState: null,
      modelSelection: null,
      runtimeMode: null,
      interactionMode: null,
    },
    {
      id: progressId,
      position: 1,
      name: "In progress",
      instruction: "Implement this issue.",
      sessionMode: "new",
      trackerState: null,
      modelSelection: null,
      runtimeMode: null,
      interactionMode: null,
    },
  ],
  cards: [
    card("card:1", backlogId, "1", null),
    card("card:2", progressId, "2", "Previous stage running"),
  ],
};

const state = vi.hoisted(() => ({
  move: vi.fn(),
  undo: vi.fn(),
  retry: vi.fn(),
  reorder: vi.fn(),
}));
const boardAtom = Atom.make(AsyncResult.success(board));
const allowedAtom = Atom.make(true);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useSearch: (() => ({ environmentId: "env-1", projectId: "project-1" })) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      boardLive: (() => boardAtom) as never,
      boardMoveCard: {
        ...actual.serverEnvironment.boardMoveCard,
        permissionAtom: (() => allowedAtom) as never,
      },
    },
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { serverEnvironment } = await import("~/state/server");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, serverEnvironment.boardMoveCard)
        ? (state.move as never)
        : Object.is(command, serverEnvironment.boardUndoMove)
          ? (state.undo as never)
          : Object.is(command, serverEnvironment.boardRetryCard)
            ? (state.retry as never)
            : Object.is(command, serverEnvironment.boardReorderColumns)
              ? (state.reorder as never)
              : useAtomCommand(command, options),
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: "project-1", environmentId: "env-1", title: "t3code" }]) as never,
  useThreadShellsForProjectRefs: () => [],
}));

import { toastManager } from "~/components/ui/toast";
import { BoardPage } from "./BoardPage";

function setup() {
  state.move.mockReset().mockResolvedValue(AsyncResult.success({ moveId }));
  state.undo.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.retry.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.reorder.mockReset().mockResolvedValue(AsyncResult.success(board));
  const registry = AtomRegistry.make();
  return {
    ui: (
      <RegistryContext value={registry}>
        <BoardPage />
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

async function moveFirstCardToProgress() {
  await userEvent.click(page.getByRole("button", { name: "Actions for #1" }));
  await userEvent.click(page.getByRole("menuitem", { name: "In progress" }));
}

describe("BoardPage", () => {
  it("renders columns and cards from the board stream", async () => {
    using context = setup();
    await using screen = await render(context.ui);
    await expect.element(screen.getByRole("heading", { name: "Backlog" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "In progress" })).toBeVisible();
    await expect.element(screen.getByText("Issue 1 title")).toBeVisible();
    await expect.element(screen.getByText("Issue 2 title")).toBeVisible();
  });

  it("Move to menu calls boardMoveCard with undoable true and shows Undo", async () => {
    using context = setup();
    await using screen = await render(context.ui);
    using toast = vi.spyOn(toastManager, "add");
    await expect.element(screen.getByText("Issue 1 title")).toBeVisible();
    await moveFirstCardToProgress();
    await vi.waitFor(() =>
      expect(state.move).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, id: "card:1", columnId: progressId, position: 1, undoable: true },
      }),
    );
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Moved to In progress",
          actionProps: expect.objectContaining({ children: "Undo" }),
        }),
      ),
    );
  });

  it("Undo calls boardUndoMove with the returned moveId", async () => {
    using context = setup();
    await using screen = await render(context.ui);
    using toast = vi.spyOn(toastManager, "add");
    await expect.element(screen.getByText("Issue 1 title")).toBeVisible();
    await moveFirstCardToProgress();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    (toast.mock.calls[0]![0].actionProps!.onClick as () => void)();
    await vi.waitFor(() =>
      expect(state.undo).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, id: "card:1", moveId },
      }),
    );
  });

  it("Move right swaps a stage with the next one", async () => {
    using context = setup();
    await using screen = await render(context.ui);
    await userEvent.click(screen.getByRole("button", { name: "Actions for Backlog" }));
    await expect.element(page.getByRole("menuitem", { name: "Move left" })).toBeDisabled();
    await userEvent.click(page.getByRole("menuitem", { name: "Move right" }));
    await vi.waitFor(() =>
      expect(state.reorder).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, ids: [progressId, backlogId] },
      }),
    );
  });

  it("card with lastError shows Retry that calls boardRetryCard", async () => {
    using context = setup();
    await using screen = await render(context.ui);
    await expect.element(screen.getByText("Previous stage running")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await vi.waitFor(() =>
      expect(state.retry).toHaveBeenCalledWith({
        environmentId,
        input: { projectId, id: "card:2" },
      }),
    );
  });
});
