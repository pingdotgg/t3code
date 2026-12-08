import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadIssueKeysEqual,
  type Board,
  type BoardCard,
  type BoardColumnId,
  type ProjectId,
} from "@t3tools/contracts";

export function cardsByColumn(board: Board): ReadonlyMap<BoardColumnId, BoardCard[]> {
  const grouped = new Map<BoardColumnId, BoardCard[]>(
    board.columns.map((column) => [column.id, []]),
  );
  for (const card of board.cards) grouped.get(card.columnId)?.push(card);
  for (const cards of grouped.values()) cards.sort((left, right) => left.position - right.position);
  return grouped;
}

export function threadsForCard(
  card: BoardCard,
  shells: ReadonlyArray<EnvironmentThreadShell>,
  projectId: ProjectId,
): EnvironmentThreadShell[] {
  return shells
    .filter(
      (shell) =>
        shell.projectId === projectId &&
        (shell.issues ?? []).some((issue) => threadIssueKeysEqual(issue, card)),
    )
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** Position is the index in the target column once the moved card is taken out, as the server reads it. */
export function dropTarget(
  board: Board,
  activeCardId: string,
  overId: string,
): { columnId: BoardColumnId; position: number } | null {
  if (overId === activeCardId) return null;
  const grouped = cardsByColumn(board);
  const overCard = board.cards.find((card) => card.id === overId);
  if (overCard !== undefined) {
    const position = grouped.get(overCard.columnId)!.findIndex((card) => card.id === overId);
    return { columnId: overCard.columnId, position };
  }
  const overColumn = board.columns.find((column) => column.id === overId);
  if (overColumn === undefined) return null;
  const position = grouped.get(overColumn.id)!.filter((card) => card.id !== activeCardId).length;
  return { columnId: overColumn.id, position };
}
