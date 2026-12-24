import { useEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { createStore, type StoreApi, useStore } from "zustand";

import { act, render } from "../../../test/render";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  removePreparingComposerImages,
  useSubmitAfterPreparingImages,
} from "./preparingComposerImages";

type QueueSubmit = ReturnType<typeof useSubmitAfterPreparingImages>["hold"];

type DraftImagesStore = StoreApi<{ readonly ids: ReadonlyArray<string>; readonly answer: string }>;

function createDraftImagesStore(): DraftImagesStore {
  return createStore(() => ({ ids: [], answer: "" }));
}

// Mirrors ChatComposer: the send reads draft images that a later effect syncs from the store.
function Probe(props: {
  targetKey: string;
  draftImagesStore: DraftImagesStore;
  onReady: (queue: QueueSubmit) => void;
  onCommit?: (images: ReadonlyArray<string>) => void;
  blocked?: boolean;
}) {
  const draftImages = useStore(props.draftImagesStore, (state) => state.ids);
  const answer = useStore(props.draftImagesStore, (state) => state.answer);
  const { hold: queue } = useSubmitAfterPreparingImages(
    props.targetKey,
    props.blocked ?? false,
    answer,
    draftImages,
  );
  const { onCommit } = props;
  useEffect(() => {
    onCommit?.(draftImages);
  }, [onCommit, draftImages]);
  props.onReady(queue);
  return null;
}

function preparingImage(id: string) {
  return { id, name: `${id}.png`, file: new File(["png"], `${id}.png`), hidden: false };
}

it("sends after pasted images finish compressing, with the compressed image in the draft", async () => {
  const target = "submit-after-preparing";
  using _store = { [Symbol.dispose]: () => cancelPreparingComposerImages(target) };
  const draftImagesStore = createDraftImagesStore();
  let queueSubmit: QueueSubmit | undefined;
  let committedImages: ReadonlyArray<string> = [];
  const onCommit = (images: ReadonlyArray<string>) => {
    committedImages = images;
  };
  const onReady = (queue: QueueSubmit) => {
    queueSubmit = queue;
  };
  await using screen = await render(
    <Probe
      targetKey={target}
      draftImagesStore={draftImagesStore}
      onCommit={onCommit}
      onReady={onReady}
    />,
    // A bare hook probe; nothing here navigates.
    { router: false },
  );
  const submit = vi.fn(() => committedImages);

  expect(queueSubmit?.(submit)).toBe(false);

  addPreparingComposerImages(target, [preparingImage("first"), preparingImage("second")]);
  expect(queueSubmit?.(submit)).toBe(true);

  await act(() => removePreparingComposerImages(target, new Set(["first"])));
  expect(submit).not.toHaveBeenCalled();

  // Intake drops the placeholder and adds the compressed image in the same tick.
  await act(() => {
    removePreparingComposerImages(target, new Set(["second"]));
    draftImagesStore.setState({ ids: ["second"] });
  });
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.results[0]?.value).toEqual(["second"]);

  submit.mockClear();
  await act(() => addPreparingComposerImages(target, [preparingImage("uploading")]));
  expect(queueSubmit?.(submit)).toBe(true);
  await screen.rerender(
    <Probe
      targetKey={target}
      draftImagesStore={draftImagesStore}
      onCommit={onCommit}
      onReady={onReady}
      blocked
    />,
  );
  await act(() => removePreparingComposerImages(target, new Set(["uploading"])));
  expect(submit).not.toHaveBeenCalled();
  await screen.rerender(
    <Probe
      targetKey={target}
      draftImagesStore={draftImagesStore}
      onCommit={onCommit}
      onReady={onReady}
    />,
  );
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.results[0]?.value).toEqual(["second"]);
});
