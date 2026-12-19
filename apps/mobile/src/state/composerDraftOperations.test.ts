import { describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "./atom-registry";
import {
  abortComposerDraftOperations,
  busyComposerDraftKeysAtom,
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
});
