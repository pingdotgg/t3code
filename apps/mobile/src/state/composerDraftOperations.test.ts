import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import {
  abortComposerDraftOperations,
  busyComposerDraftKeysAtom,
  composerAttachmentImportKeysAtom,
  moveComposerAttachmentImports,
  startComposerDraftOperation,
} from "./composerDraftOperations";

const busyKeys = () => [...appAtomRegistry.get(busyComposerDraftKeysAtom)];

describe("composer draft operations", () => {
  it("aborts every running operation for the draft and leaves other drafts alone", () => {
    const first = startComposerDraftOperation("thread-a");
    const second = startComposerDraftOperation("thread-a");
    const other = startComposerDraftOperation("thread-b");

    // A thread's move waits on these keys, so they must clear on abort and on finish.
    expect(busyKeys()).toEqual(["thread-a", "thread-b"]);

    abortComposerDraftOperations("thread-a");

    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(other.signal.aborted).toBe(false);
    expect(busyKeys()).toEqual(["thread-b"]);
    other.finish();
    expect(busyKeys()).toEqual([]);
  });

  it("stops counting a pick as busy once its files are chosen, since they follow a move", () => {
    const pick = startComposerDraftOperation("picking");
    expect(busyKeys()).toEqual(["picking"]);
    pick.startAttachmentImport();
    expect(busyKeys()).toEqual([]);
    pick.finish();
  });

  it("moves the import key along with an attachment import", () => {
    const pick = startComposerDraftOperation("queued-edit");
    pick.startAttachmentImport();
    const published: Array<ReadonlyArray<string>> = [];
    const stop = appAtomRegistry.subscribe(composerAttachmentImportKeysAtom, (keys) =>
      published.push([...keys]),
    );

    moveComposerAttachmentImports("queued-edit", "thread");
    expect(pick.draftKey()).toBe("thread");
    pick.finish();
    stop();

    expect(published).toEqual([["thread"], []]);
  });
});
