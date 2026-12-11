import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  requestConfirmDialog,
  requestConfirmDialogChoice,
  resetConfirmDialogForTests,
  respondToConfirmDialog,
  setConfirmDialogChecked,
  subscribeConfirmDialogHost,
} from "./confirmDialog";

const mountHost = () => subscribeConfirmDialogHost(() => {});

function requireConfirmation<A>(confirmation: Promise<A> | undefined): Promise<A> {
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
    const second = requireConfirmation(requestConfirmDialog("Delete the thread?"));

    respondToConfirmDialog(false);
    await expect(first).resolves.toBe(false);
    expect(readConfirmDialogState()).toEqual({
      status: "closing",
      message: "Delete the project?",
      variant: "default",
      initialFocus: "confirm",
      checked: false,
    });

    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toEqual({
      status: "confirming",
      message: "Delete the thread?",
      variant: "default",
      checked: false,
    });

    respondToConfirmDialog(true);
    await expect(second).resolves.toBe(true);
    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toEqual({ status: "idle" });
    unregister();
  });

  it("reports the checkbox only on confirm and starts each dialog unchecked", async () => {
    const unregister = mountHost();
    const checkbox = { label: "Also delete worktree" };
    const plain = requireConfirmation(requestConfirmDialogChoice("Delete thread?"));
    setConfirmDialogChecked(true);
    expect(readConfirmDialogState()).toMatchObject({ checked: false });
    respondToConfirmDialog(true);
    await expect(plain).resolves.toEqual({ confirmed: true, checked: false });
    completeConfirmDialogClose();

    const cancelled = requireConfirmation(requestConfirmDialogChoice("Delete A?", { checkbox }));
    const confirmed = requireConfirmation(requestConfirmDialogChoice("Delete B?", { checkbox }));
    setConfirmDialogChecked(true);
    respondToConfirmDialog(false);
    await expect(cancelled).resolves.toEqual({ confirmed: false, checked: false });
    completeConfirmDialogClose();
    expect(readConfirmDialogState()).toMatchObject({ message: "Delete B?", checked: false });
    setConfirmDialogChecked(true);
    respondToConfirmDialog(true);
    await expect(confirmed).resolves.toEqual({ confirmed: true, checked: true });
    unregister();
  });
});
