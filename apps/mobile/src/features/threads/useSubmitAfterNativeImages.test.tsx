import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { moveComposerDraftImports } from "../../state/composerDraftOperations";
import { useSubmitAfterNativeImages } from "./useSubmitAfterNativeImages";

function setup() {
  const root = createRoot(document.createElement("div"));
  let queue: ReturnType<typeof useSubmitAfterNativeImages>;
  let generation = 0;
  let draftKey = "draft";
  let blocked = false;
  const onSubmit = vi.fn();
  const preparations: Array<(success: boolean) => void> = [];
  const onPasteImages = vi.fn(
    (_uris: ReadonlyArray<string>, _draftKey: string) =>
      new Promise<boolean>((resolve) => preparations.push(resolve)),
  );
  function Probe() {
    const current = useSubmitAfterNativeImages({
      draftKey,
      readResetGeneration: () => generation,
      blocked,
      onPasteImages,
      onSubmit: (action) => {
        if (!blocked) onSubmit(action);
      },
    });
    useLayoutEffect(() => {
      queue = current;
    });
    return null;
  }
  const render = () => act(() => root.render(<Probe />));
  render();
  return {
    get queue() {
      return queue!;
    },
    onSubmit,
    onPasteImages,
    showDraft(key: string) {
      draftKey = key;
      generation += 1;
      render();
    },
    setBlocked(value: boolean) {
      blocked = value;
      render();
    },
    reset() {
      generation += 1;
      render();
    },
    async finish(success: boolean) {
      await act(async () => {
        preparations.shift()!(success);
      });
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("keeps the draft unsent when an accepted paste fails", async () => {
  using state = setup();
  const release = state.queue.afterDictation("queue");
  const finishContext = state.queue.beginContextPaste();
  act(() => finishContext(false));
  act(release);
  expect(state.onSubmit).not.toHaveBeenCalled();
  const releaseText = state.queue.afterDictation();
  await act(async () => {
    const finishText = state.queue.beginTextPaste();
    releaseText();
    finishText(false);
  });
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.queue.imagesPending(1);
  expect(state.queue.deferSend()).toBe(true);
  act(() => state.queue.imagesPending(-1));
  expect(state.onSubmit).not.toHaveBeenCalled();
  const paste = state.queue.pasteImages(["image"]);
  expect(state.queue.deferSend()).toBe(true);
  await state.finish(false);
  await paste;
  expect(state.onSubmit).not.toHaveBeenCalled();

  const first = state.queue.pasteImages(["failed"]);
  const second = state.queue.pasteImages(["successful"]);
  state.queue.deferSend();
  await state.finish(false);
  await state.finish(true);
  await Promise.all([first, second]);
  expect(state.onSubmit).not.toHaveBeenCalled();

  const retry = state.queue.pasteImages(["retry"]);
  state.queue.deferSend();
  await state.finish(true);
  await retry;
  expect(state.onSubmit).toHaveBeenCalledOnce();
});

it("sends once when dictation and pastes finish on the original draft", async () => {
  using state = setup();
  const release = state.queue.afterDictation("steer");
  const finishContext = state.queue.beginContextPaste();
  act(release);
  expect(state.onSubmit).not.toHaveBeenCalled();
  act(() => finishContext(true));
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer");
  state.onSubmit.mockClear();
  const stale = state.queue.afterDictation();
  const finishStale = state.queue.beginContextPaste();
  act(stale);
  state.reset();
  expect(state.queue.deferSend()).toBe(false);
  const next = state.queue.beginContextPaste();
  act(() => finishStale(false));
  expect(state.queue.isPending()).toBe(true);
  act(() => next(true));
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.queue.imagesPending(2);
  expect(state.queue.deferSend("queue")).toBe(true);
  const first = state.queue.pasteImages(["first"]);
  const second = state.queue.pasteImages(["second"]);
  state.queue.deferSend("steer");
  await state.finish(true);
  act(() => state.queue.imagesPending(-2));
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.setBlocked(true);
  await state.finish(true);
  await Promise.all([first, second]);
  expect(state.onSubmit).not.toHaveBeenCalled();
  state.setBlocked(false);
  expect(state.onSubmit).toHaveBeenCalledExactlyOnceWith("steer");
  state.setBlocked(true);
  state.setBlocked(false);
  expect(state.onSubmit).toHaveBeenCalledOnce();
});

it("holds a send for a paste the native editor still reads after its draft moved", async () => {
  using state = setup();
  state.showDraft("edit");
  let receive!: (uris: ReadonlyArray<string>) => void;
  act(() => (receive = state.queue.receiveImages(1)));
  expect(state.queue.deferSend()).toBe(true);

  moveComposerDraftImports("edit", "thread");
  state.showDraft("thread");
  expect(state.queue.pendingImages).toBe(1);
  act(() => receive(["image"]));
  expect(state.onPasteImages).toHaveBeenCalledExactlyOnceWith(["image"], "thread");
  expect(state.queue.isPending()).toBe(true);
  await state.finish(true);

  expect(state.queue.isPending()).toBe(false);
  expect(state.onSubmit).not.toHaveBeenCalled();
});

it("awaits a draft's own paste again once the composer returns to it", async () => {
  using state = setup();
  let receive!: (uris: ReadonlyArray<string>) => void;
  act(() => (receive = state.queue.receiveImages(1)));
  state.showDraft("edit");
  expect(state.queue.isPending()).toBe(false);

  state.showDraft("draft");
  expect(state.queue.pendingImages).toBe(1);
  act(() => receive([]));
  expect(state.queue.isPending()).toBe(false);
});
