import { memo, useRef } from "react";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { act, render, stubGlobal } from "../../../test/render";
import { type ThreadPopout, useThreadPopoutStore } from "~/threadPopoutStore";

import {
  beginThreadContextDrag,
  dropOnThreadPopout,
  endThreadContextDrag,
  THREAD_CONTEXT_DROP_EVENT,
  threadContextDropTargetProps,
  useThreadContextDrop,
} from "./threadContextDrag";

const ENVIRONMENT_ID = "environment-local" as EnvironmentId;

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

describe("dropOnThreadPopout", () => {
  const dragged: ScopedThreadRef = {
    environmentId: ENVIRONMENT_ID,
    threadId: "thread-dragged" as ThreadId,
  };

  // A frame has its own document and clock, like a pop-out window.
  function openPopout() {
    const stack = new DisposableStack();
    stack.defer(() => {
      endThreadContextDrag();
      useThreadPopoutStore.setState({ popouts: [] });
      frame.remove();
    });
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const view = frame.contentWindow as Window & typeof globalThis;
    const composer = view.document.createElement("div");
    Object.assign(composer.style, { position: "fixed", inset: "0" });
    for (const [name, value] of Object.entries(threadContextDropTargetProps())) {
      composer.setAttribute(name, value);
    }
    view.document.body.append(composer);
    const drops: Array<unknown> = [];
    composer.addEventListener(THREAD_CONTEXT_DROP_EVENT, (event) =>
      drops.push((event as CustomEvent).detail),
    );
    useThreadPopoutStore.setState({
      popouts: [
        {
          key: "popout",
          name: "t3-thread-popout:1",
          threadRef: dragged,
          window: view,
          chat: view.document.body,
          popups: view.document.body,
          ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
          stopMirroringStyles: () => {},
        },
      ],
    });
    const hearPointer = (clientX = 5) =>
      view.document.dispatchEvent(
        new view.PointerEvent("pointermove", { clientX, clientY: 5, bubbles: true }),
      );
    return { drops, hearPointer, [Symbol.dispose]: () => stack.dispose() };
  }

  const releasedAgo = (ms: number, clientX = 0) => ({
    timeStamp: new PointerEvent("pointerup").timeStamp - ms,
    clientX,
    clientY: 0,
    view: window,
  });

  it("gives the threads to the pop-out that hears the pointer at the release", async () => {
    using popout = openPopout();
    // Both windows in the screen's corner: the places say the release at 1500 is on no pop-out.
    const corner = { x: 0, y: 0, scale: 1 };
    const placements = Promise.resolve({
      main: corner,
      popouts: { "t3-thread-popout:1": corner },
    });
    using _bridge = stubGlobal("desktopBridge", { getThreadPopoutPlacements: () => placements });
    beginThreadContextDrag();
    await placements;

    const claimed = dropOnThreadPopout([dragged], releasedAgo(0, 1500));
    popout.hearPointer();

    expect(await claimed).toBe(true);
    expect(popout.drops).toEqual([[dragged]]);
  });

  it("leaves a pop-out alone that the pointer reaches after the release", async () => {
    using popout = openPopout();
    beginThreadContextDrag();

    const claimed = dropOnThreadPopout([dragged], releasedAgo(100));
    popout.hearPointer();

    expect(await claimed).toBe(false);
    expect(popout.drops).toEqual([]);
  });

  it("keeps a release inside the main window when the pop-out hears no composer", async () => {
    using popout = openPopout();
    beginThreadContextDrag();

    const claimed = dropOnThreadPopout([dragged], releasedAgo(0));
    popout.hearPointer(-1);

    expect(await claimed).toBe(false);
  });

  it("keeps a release that the main window goes on hearing", async () => {
    using popout = openPopout();
    beginThreadContextDrag();

    const claimed = dropOnThreadPopout([dragged], releasedAgo(0));
    document.dispatchEvent(new PointerEvent("pointermove", { clientX: 1, clientY: 1 }));
    popout.hearPointer();

    expect(await claimed).toBe(false);
    expect(popout.drops).toEqual([]);
  });

  it("does not hold a release while no pop-out is open", () => {
    using _drag = { [Symbol.dispose]: endThreadContextDrag };
    beginThreadContextDrag();

    expect(dropOnThreadPopout([dragged], releasedAgo(0))).toBe(false);
  });
});
