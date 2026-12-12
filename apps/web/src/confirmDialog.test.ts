import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  requestChoiceDialog,
  requestConfirmDialog,
  resetConfirmDialogForTests,
  respondToConfirmDialog,
  subscribeConfirmDialogHost,
} from "./confirmDialog";

const mountHost = () => subscribeConfirmDialogHost(() => {});

function requireConfirmation(confirmation: Promise<boolean> | undefined): Promise<boolean> {
  if (!confirmation) {
    throw new Error("Expected a registered confirmation host.");
  }
  return confirmation;
}

describe("confirm dialog coordinator", () => {
  beforeEach(() => {
    resetConfirmDialogForTests();
  });

  it("serializes concurrent confirmations", async () => {
    const unregister = mountHost();
    const first = requireConfirmation(
      requestConfirmDialog("Delete the project?", { initialFocus: "confirm" }),
    );
    const second = requireConfirmation(requestConfirmDialog("Delete the worktree too?"));

    respondToConfirmDialog(false);
    await expect(first).resolves.toBe(false);
    expect(readConfirmDialogState()).toEqual({
      status: "closing",
      message: "Delete the project?",
      variant: "default",
      initialFocus: "confirm",
    });

    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toEqual({
      status: "confirming",
      message: "Delete the worktree too?",
      variant: "default",
    });

    respondToConfirmDialog(true);
    await expect(second).resolves.toBe(true);
    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toEqual({ status: "idle" });
    unregister();
  });

  it("answers a choice dialog with the chosen id, and with null when cancelled", async () => {
    const unregister = mountHost();
    const choices = [
      { id: "keep", label: "Keep", variant: "outline" },
      { id: "delete", label: "Delete", variant: "destructive" },
    ] as const;
    const chosen = requestChoiceDialog("Delete the worktree too?", choices);
    const cancelled = requestChoiceDialog("Delete the worktree too?", choices);
    const dismissed = requestChoiceDialog("Delete the worktree too?", choices);

    respondToConfirmDialog("delete");
    completeConfirmDialogClose();
    respondToConfirmDialog(false);
    completeConfirmDialogClose();
    unregister();

    await expect(Promise.all([chosen, cancelled, dismissed])).resolves.toEqual([
      "delete",
      null,
      null,
    ]);
  });
});
