import { mSource } from "gt-react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveConfirmDialogCopy } from "./components/ConfirmDialogHost";
import {
  confirmDialogsFor,
  requestConfirmDialog,
  requestRememberableConfirmDialog,
  resetConfirmDialogForTests,
} from "./confirmDialog";
import {
  authorizeMcpAppToolCall,
  clearMcpAppToolDecisions,
  readMcpAppToolDecision,
  resetMcpAppToolDecisionsForTests,
  revokeMcpAppToolDecision,
} from "./mcpAppToolDecisions";

const main = confirmDialogsFor(globalThis.window);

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
    const unregister = main.subscribe(() => {});
    const first = requireConfirmation(
      requestConfirmDialog("Delete the project?", { initialFocus: "confirm" }),
    );
    const second = requireConfirmation(requestConfirmDialog("Delete the worktree too?"));

    const firstQuestion = main.read();
    main.respond(firstQuestion, false);
    await expect(first).resolves.toBe(false);
    expect(main.read()).toEqual({
      status: "closing",
      message: "Delete the project?",
      variant: "default",
      initialFocus: "confirm",
    });

    main.completeClose(main.read());
    main.respond(firstQuestion, true);
    expect(main.read()).toEqual({
      status: "confirming",
      message: "Delete the worktree too?",
      variant: "default",
    });

    main.respond(main.read(), true);
    await expect(second).resolves.toBe(true);
    main.completeClose(main.read());
    expect(main.read()).toEqual({ status: "idle" });
    unregister();
  });

  it("cancels every unanswered request in a closed window and leaves main alone", async () => {
    const view = {} as Window;
    const popout = confirmDialogsFor(view);
    const closeMain = main.subscribe(() => {});
    const closePopout = popout.subscribe(() => {});
    const keep = requireConfirmation(requestConfirmDialog("Continue?"));
    const first = requireConfirmation(requestConfirmDialog("Close terminal?", undefined, view));
    const second = requireConfirmation(requestConfirmDialog("Delete worktree?", undefined, view));
    closePopout();
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(main.read()).toMatchObject({ status: "confirming", message: "Continue?" });
    main.respond(main.read(), true);
    await expect(keep).resolves.toBe(true);
    closeMain();
  });

  it("carries the remembered flag on rememberable confirmations", async () => {
    const unregister = main.subscribe(() => {});
    const pending = requestRememberableConfirmDialog(
      "Allow heygen to run internal_widget_event?",
      "Remember my choice for internal_widget_event",
    );
    expect(pending).toBeDefined();
    expect(main.read()).toMatchObject({
      status: "confirming",
      message: "Allow heygen to run internal_widget_event?",
      rememberLabel: "Remember my choice for internal_widget_event",
    });

    main.respond(main.read(), false, true);
    await expect(pending).resolves.toEqual({ confirmed: false, remembered: true });
    main.completeClose(main.read());
    expect(main.read()).toEqual({ status: "idle" });
    unregister();
  });
});

describe("authorizeMcpAppToolCall", () => {
  beforeEach(() => {
    resetMcpAppToolDecisionsForTests();
  });

  it("coalesces concurrent bursts and remembers always-decline across later calls", async () => {
    let resolvePrompt!: (result: { confirmed: boolean; remembered: boolean }) => void;
    const prompt = vi.fn(
      () =>
        new Promise<{ confirmed: boolean; remembered: boolean }>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    const first = authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt);
    const second = authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt);
    const third = authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt);
    expect(prompt).toHaveBeenCalledTimes(1);

    resolvePrompt({ confirmed: false, remembered: true });
    await expect(Promise.all([first, second, third])).resolves.toEqual([false, false, false]);
    expect(readMcpAppToolDecision("heygen", "internal_widget_event")).toBe("deny");

    // Subsequent calls resolve immediately without prompting again.
    await expect(authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt)).resolves.toBe(
      false,
    );
    expect(prompt).toHaveBeenCalledTimes(1);

    // Revoking restores prompting.
    revokeMcpAppToolDecision("heygen", "internal_widget_event");
    expect(readMcpAppToolDecision("heygen", "internal_widget_event")).toBeUndefined();
    clearMcpAppToolDecisions();
  });

  it("declines a concurrent burst on one-time cancel without saving a persistent decision", async () => {
    let resolvePrompt!: (result: { confirmed: boolean; remembered: boolean }) => void;
    const prompt = vi.fn(
      () =>
        new Promise<{ confirmed: boolean; remembered: boolean }>((resolve) => {
          resolvePrompt = resolve;
        }),
    );

    const first = authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt);
    const second = authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt);
    expect(prompt).toHaveBeenCalledTimes(1);

    resolvePrompt({ confirmed: false, remembered: false });
    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(readMcpAppToolDecision("heygen", "internal_widget_event")).toBeUndefined();
  });

  it("remembers always-allow for the server and tool", async () => {
    const prompt = vi.fn(async () => ({ confirmed: true, remembered: true }));

    await expect(authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt)).resolves.toBe(
      true,
    );
    await expect(authorizeMcpAppToolCall("heygen", "internal_widget_event", prompt)).resolves.toBe(
      true,
    );
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(readMcpAppToolDecision("heygen", "internal_widget_event")).toBe("allow");
  });
});

describe("resolveConfirmDialogCopy", () => {
  it("does not split mid-URL on query-string question marks", () => {
    expect(resolveConfirmDialogCopy("Open https://example.com?foo=bar", mSource)).toEqual({
      title: "Confirm action",
      description: "Open https://example.com?foo=bar",
    });

    expect(
      resolveConfirmDialogCopy(
        "Open https://example.com?foo=bar? This opens in your browser.",
        mSource,
      ),
    ).toEqual({
      title: "Open https://example.com?foo=bar?",
      description: "This opens in your browser.",
    });

    expect(resolveConfirmDialogCopy("削除しますか？この操作は取り消せません。", mSource)).toEqual({
      title: "削除しますか？",
      description: "この操作は取り消せません。",
    });
  });
});
