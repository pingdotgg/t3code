import { describe, expect, it, vi } from "@effect/vitest";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { createFileTreeDragMentionController } from "./fileTreeDragMention.ts";

const makeTransfer = (plainText = "") => {
  const data = new Map<string, string>([["text/plain", plainText]]);
  return {
    setData: (format: string, value: string) => void data.set(format, value),
    getData: (format: string) => data.get(format) ?? "",
    data,
  };
};

const rowNode = (path: string) => ({
  getAttribute: (name: string) => (name === "data-item-path" ? path : null),
});

describe("createFileTreeDragMentionController", () => {
  it("tags a row drag with the mention payload and flags the drag", () => {
    const controller = createFileTreeDragMentionController({});
    const transfer = makeTransfer();
    controller.handleDragStart({
      dataTransfer: transfer,
      composedPath: () => [{}, rowNode("docs/index.md"), {}],
    });
    expect(transfer.getData(COMPOSER_MENTION_DRAG_TYPE)).toBe("[index.md](docs/index.md)");
    expect(controller.isDragInProgress()).toBe(true);
  });

  it("restores the prior selection when dragging an unselected row", () => {
    const controller = createFileTreeDragMentionController({});
    const transfer = makeTransfer();
    const deselect = vi.fn();
    const select = vi.fn();

    controller.handleSelectionChange(["docs/index.md"]);
    controller.handleDragStart({
      dataTransfer: transfer,
      composedPath: () => [{}, rowNode("README.md"), {}],
    });
    controller.handleSelectionChange(["README.md"]);
    controller.handleDragEnd(deselect, select);

    expect(deselect).toHaveBeenCalledWith("README.md");
    expect(select).toHaveBeenCalledWith("docs/index.md");
  });

  it("clears a dragstart that is prevented after capture", async () => {
    const controller = createFileTreeDragMentionController({});
    const transfer = makeTransfer();
    let prevented = false;
    const event = {
      dataTransfer: transfer,
      composedPath: () => [{}, rowNode("README.md"), {}],
      get defaultPrevented() {
        return prevented;
      },
    };

    controller.handleDragStart(event);
    prevented = true;
    await Promise.resolve();

    expect(controller.isDragInProgress()).toBe(false);
  });
});
