import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { BoardView, type BoardColumn } from "./board-view";

interface Fruit {
  readonly id: string;
  readonly name: string;
}

const columns: BoardColumn<Fruit>[] = [
  {
    id: "todo",
    title: "To do",
    items: [
      { id: "apple", name: "Apple" },
      { id: "banana", name: "Banana" },
    ],
  },
  { id: "done", title: "Done", items: [{ id: "cherry", name: "Cherry" }] },
  { id: "later", title: "Later", items: [] },
];

describe("BoardView", () => {
  it("shows a count per column", async () => {
    await using screen = await render(
      <BoardView
        columns={columns}
        getItemId={(item) => item.id}
        renderCard={(item) => item.name}
        onMove={() => undefined}
        labels={{ emptyColumn: "No cards" }}
      />,
    );
    const counts = [...screen.container.querySelectorAll('[data-slot="board-column-count"]')].map(
      (node) => node.textContent,
    );
    expect(counts).toEqual(["2", "1", "0"]);
    await expect.element(screen.getByText("No cards")).toBeVisible();
  });

  it("moves a card to another column with the keyboard and reports it", async () => {
    const onMove = vi.fn();
    await using screen = await render(
      <BoardView
        columns={columns}
        getItemId={(item) => item.id}
        renderCard={(item) => item.name}
        onMove={onMove}
      />,
    );
    const card = screen.container.querySelector<HTMLElement>('[data-slot="board-card"]');
    card?.focus();
    await userEvent.keyboard(" ");
    // dnd-kit attaches its key listeners after activation, so wait for the lifted state.
    await expect
      .element(screen.getByRole("button", { name: "Apple" }).first())
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-column-id="done"]')?.textContent).toContain(
        "Apple",
      ),
    );
    await userEvent.keyboard(" ");
    await vi.waitFor(() => expect(onMove).toHaveBeenCalledTimes(1));
    const move = onMove.mock.calls[0]?.[0];
    expect(move).toMatchObject({ itemId: "apple", fromColumnId: "todo", toColumnId: "done" });
  });
});
