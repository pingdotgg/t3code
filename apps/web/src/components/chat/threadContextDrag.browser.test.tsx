import { memo, useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

import { act, render } from "../../../test/render";
import { SPLIT_DROP_EVENT, SPLIT_PREVIEW_EVENT } from "../../splitWorkspace";
import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
  THREAD_CONTEXT_DROP_EVENT,
  useThreadContextDrop,
} from "./threadContextDrag";

const ENVIRONMENT_ID = "environment-local" as EnvironmentId;

it("allows composer drops for popped-out threads while suppressing split previews and drops", async () => {
  const threadRef = {
    environmentId: ENVIRONMENT_ID,
    threadId: "thread-popped-out" as ThreadId,
  };
  const { popouts } = useThreadPopoutStore.getState();
  const popout = { key: scopedThreadKey(threadRef), threadRef } as ThreadPopout;
  useThreadPopoutStore.setState({ popouts: [...popouts, popout] });
  using _cleanup = {
    [Symbol.dispose]: () => {
      endThreadContextDrag();
      useThreadPopoutStore.setState({ popouts });
    },
  };
  await using screen = await render(
    <section data-split-drop="">
      <div data-thread-context-drop="" />
    </section>,
  );
  const pane = screen.container.querySelector("[data-split-drop]")!;
  const composer = pane.querySelector("[data-thread-context-drop]")!;
  using hitTest = vi.spyOn(document, "elementFromPoint").mockReturnValue(pane);
  const split = vi.fn();
  const contextDrop = vi.fn();
  pane.addEventListener(SPLIT_PREVIEW_EVENT, split);
  pane.addEventListener(SPLIT_DROP_EVENT, split);
  composer.addEventListener(THREAD_CONTEXT_DROP_EVENT, contextDrop);
  const point = { x: 0, y: 0 };

  moveThreadContextDrag(point, { title: "Popped-out thread", count: 1 }, threadRef);
  expect(dropThreadContext(point, [threadRef])).toBe(false);
  expect(split).not.toHaveBeenCalled();
  hitTest.mockReturnValue(composer);
  expect(dropThreadContext(point, [threadRef])).toBe(true);
  expect(contextDrop).toHaveBeenCalledOnce();
});

// ChatComposer is memoized and reused across thread navigation; each render's
// drop callback must write into the draft of the thread it last rendered.
const ComposerDropTarget = memo(function ComposerDropTarget({
  draftKey,
  drafts,
}: {
  draftKey: string;
  drafts: Map<string, Array<ThreadId>>;
}) {
  const targetRef = useRef<HTMLDivElement | null>(null);
  useThreadContextDrop(targetRef, ENVIRONMENT_ID, draftKey, (refs, isActive) => {
    if (!isActive()) return;
    drafts.get(draftKey)?.push(...refs.map((ref) => ref.threadId));
  });
  return <div data-drop-target ref={targetRef} />;
});

describe("useThreadContextDrop", () => {
  it("drops into the last rendered thread's draft when the memoized target is reused", async () => {
    const drafts = new Map<string, Array<ThreadId>>([
      ["thread-a", []],
      ["thread-b", []],
    ]);

    await using screen = await render(<ComposerDropTarget draftKey="thread-a" drafts={drafts} />);
    await screen.rerender(<ComposerDropTarget draftKey="thread-b" drafts={drafts} />);

    const dropped: ScopedThreadRef = {
      environmentId: ENVIRONMENT_ID,
      threadId: "thread-dropped" as ThreadId,
    };
    const target = screen.container.querySelector("[data-drop-target]");
    expect(target).not.toBeNull();
    await act(() => {
      target!.dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: [dropped] }));
    });

    expect(drafts.get("thread-b")).toEqual(["thread-dropped"]);
    expect(drafts.get("thread-a")).toEqual([]);
  });
});
