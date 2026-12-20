import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const draft = vi.hoisted(() => ({ text: "" }));
const storeKey = vi.hoisted(() => vi.fn());
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => storeKey }));
vi.mock("./SecretRequestCard", () => ({ fillPendingSecretRequest: () => false }));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: () => ({ text: draft.text }),
  insertComposerDraftText: (
    _draftKey: string,
    value: string,
    target: { readonly text: string; readonly start: number; readonly end: number },
  ) => {
    expect(target.text).toBe(draft.text);
    draft.text = draft.text.slice(0, target.start) + value + draft.text.slice(target.end);
  },
  setComposerContextImporting: vi.fn(),
}));

import * as Dialog from "../../components/ui/Dialog";
import { useSecurePastedKeys } from "./useSecurePastedKeys";

const KEY = `ghp_${"aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(2).slice(0, 36)}`;

function setup() {
  vi.mocked(Dialog.alert).mockClear();
  vi.mocked(Dialog.confirm).mockClear();
  storeKey.mockReset();
  const root = createRoot(document.createElement("div"));
  let keys: ReturnType<typeof useSecurePastedKeys>;
  function Probe() {
    const current = useSecurePastedKeys({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      draftKey: "draft",
      canStore: true,
      canFill: false,
    });
    useLayoutEffect(() => {
      keys = current;
    });
    return null;
  }
  act(() => root.render(<Probe />));
  return {
    get keys() {
      return keys!;
    },
    /** Pastes `next` over the draft and returns the dialog that offers to save its key. */
    paste(previous: string, next: string) {
      draft.text = next;
      act(() => keys!.offer(previous, next));
      expect(Dialog.confirm).toHaveBeenCalledTimes(1);
      return vi.mocked(Dialog.confirm).mock.calls[0]![0];
    },
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

it("holds sends until the key is saved and its reference is in the draft", async () => {
  using state = setup();
  let stored: (value: unknown) => void = () => {};
  storeKey.mockReturnValue(new Promise((resolve) => (stored = resolve)));
  const dialog = state.paste("Use  here", `Use ${KEY} here`);
  expect(state.keys.offering).toBe(true);
  expect(state.keys.isOffering()).toBe(true);

  act(() => dialog.onConfirm());
  expect(draft.text).not.toContain(KEY);
  expect(state.keys.offering).toBe(true);

  await act(async () => stored(AsyncResult.success({ file: "/secrets/key" })));
  expect(draft.text).toContain("/secrets/key");
  expect(draft.text).not.toContain(KEY);
  expect(state.keys.offering).toBe(false);
});

it("saves the key after something else joined the draft while the dialog was open", async () => {
  using state = setup();
  storeKey.mockResolvedValue(AsyncResult.success({ file: "/secrets/key" }));
  const dialog = state.paste("", KEY);
  draft.text = `[image](context:image) ${KEY} [image](context:other)`;

  await act(async () => dialog.onConfirm());
  expect(storeKey).toHaveBeenCalledWith(
    expect.objectContaining({ input: { threadId: "thread", value: KEY } }),
  );
  expect(draft.text).not.toContain(KEY);
  expect(draft.text).toContain("/secrets/key");
  expect(draft.text).toContain("context:other");
});

it("says so when the pasted key is no longer in the draft", async () => {
  using state = setup();
  const dialog = state.paste("", KEY);
  draft.text = "";

  await act(async () => dialog.onConfirm());
  expect(storeKey).not.toHaveBeenCalled();
  expect(Dialog.alert).toHaveBeenCalledWith("Could not save the secret. Try again.");
  expect(state.keys.offering).toBe(false);
});

it("keeps a key out of the draft when saving it fails, and lets one kept as text be sent", async () => {
  using state = setup();
  storeKey.mockResolvedValue(AsyncResult.failure(Cause.fail("offline")));
  const dialog = state.paste("", KEY);
  await act(async () => dialog.onConfirm());
  expect(draft.text).not.toContain(KEY);
  expect(Dialog.alert).toHaveBeenCalledTimes(1);

  vi.mocked(Dialog.confirm).mockClear();
  const again = state.paste("", KEY);
  act(() => again.onCancel?.());
  expect(draft.text).toBe(KEY);
  expect(state.keys.isOffering()).toBe(false);
});
