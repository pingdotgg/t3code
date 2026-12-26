import { memo, useRef } from "react";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { act, render } from "../../../test/render";
import {
  insertThreadContextInActiveComposer,
  startThreadContextPointerDrag,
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

// Keep the key stable to isolate effect-event updates; React 19.2 retained initial props.
const StableKeyDropTarget = memo(function StableKeyDropTarget({
  received,
}: {
  received: Array<ThreadId>;
}) {
  const targetRef = useRef<HTMLDivElement | null>(null);
  useThreadContextDrop(targetRef, ENVIRONMENT_ID, "thread-a", (refs) => {
    received.push(...refs.map((ref) => ref.threadId));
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

  it("reads the latest props in a memoized target whose listener stays attached", async () => {
    const first: Array<ThreadId> = [];
    const latest: Array<ThreadId> = [];

    await using screen = await render(<StableKeyDropTarget received={first} />);
    await screen.rerender(<StableKeyDropTarget received={latest} />);

    const target = screen.container.querySelector("[data-drop-target]");
    expect(target).not.toBeNull();
    await act(() => {
      target!.dispatchEvent(
        new CustomEvent(THREAD_CONTEXT_DROP_EVENT, {
          detail: [{ environmentId: ENVIRONMENT_ID, threadId: "thread-dropped" as ThreadId }],
        }),
      );
    });

    expect(latest).toEqual(["thread-dropped"]);
    expect(first).toEqual([]);
  });

  it("inserts a thread reference into the visible composer and prefers the focused one", async () => {
    const first: Array<ThreadId> = [];
    const second: Array<ThreadId> = [];

    function TwoComposers() {
      const firstRef = useRef<HTMLDivElement | null>(null);
      const secondRef = useRef<HTMLDivElement | null>(null);
      useThreadContextDrop(firstRef, ENVIRONMENT_ID, "first", (refs) => {
        first.push(...refs.map((ref) => ref.threadId));
      });
      useThreadContextDrop(secondRef, ENVIRONMENT_ID, "second", (refs) => {
        second.push(...refs.map((ref) => ref.threadId));
      });
      return (
        <div>
          <div
            {...threadContextDropTargetProps()}
            ref={firstRef}
            style={{ width: 200, height: 60 }}
          >
            <input data-first-input />
          </div>
          <div
            {...threadContextDropTargetProps()}
            ref={secondRef}
            style={{ width: 200, height: 60 }}
          >
            <input data-second-input />
          </div>
        </div>
      );
    }

    await using screen = await render(<TwoComposers />);
    const threadA = {
      environmentId: ENVIRONMENT_ID,
      threadId: "working-a" as ThreadId,
      title: "Working A",
    };
    await act(() => {
      expect(insertThreadContextInActiveComposer([threadA])).toBe(true);
    });
    expect(first).toEqual(["working-a"]);
    expect(second).toEqual([]);

    const secondInput = screen.container.querySelector<HTMLInputElement>("[data-second-input]");
    secondInput?.focus();
    const threadB = {
      environmentId: ENVIRONMENT_ID,
      threadId: "working-b" as ThreadId,
      title: "Working B",
    };
    await act(() => {
      expect(insertThreadContextInActiveComposer([threadB])).toBe(true);
    });
    expect(second).toEqual(["working-b"]);
  });

  it("drags a right-sidebar thread card into the composer without triggering its click handler", async () => {
    const dropped: Array<ThreadId> = [];
    let clicked = 0;

    function DragHarness() {
      const targetRef = useRef<HTMLDivElement | null>(null);
      useThreadContextDrop(targetRef, ENVIRONMENT_ID, "composer", (refs) => {
        dropped.push(...refs.map((ref) => ref.threadId));
      });
      return (
        <div style={{ display: "flex", gap: 24 }}>
          <div
            data-composer
            {...threadContextDropTargetProps()}
            ref={targetRef}
            style={{ width: 160, height: 80 }}
          />
          <button
            data-working-card
            type="button"
            onPointerDown={(event) =>
              startThreadContextPointerDrag(
                event.nativeEvent,
                { environmentId: ENVIRONMENT_ID, threadId: "working-drag" as ThreadId },
                "Working card",
              )
            }
            onClick={() => {
              clicked += 1;
            }}
            style={{ width: 160, height: 40 }}
          >
            Working card
          </button>
        </div>
      );
    }

    await using screen = await render(<DragHarness />);
    const card = screen.container.querySelector<HTMLButtonElement>("[data-working-card]")!;
    const composer = screen.container.querySelector<HTMLDivElement>("[data-composer]")!;
    const cardRect = card.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();

    await act(() => {
      card.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          buttons: 1,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: cardRect.left + 10,
          clientY: cardRect.top + 10,
        }),
      );
      document.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          button: 0,
          buttons: 1,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: composerRect.left + 20,
          clientY: composerRect.top + 20,
        }),
      );
      document.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          buttons: 0,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: composerRect.left + 20,
          clientY: composerRect.top + 20,
        }),
      );
      card.click();
    });

    expect(dropped).toEqual(["working-drag"]);
    expect(clicked).toBe(0);
  });
});
