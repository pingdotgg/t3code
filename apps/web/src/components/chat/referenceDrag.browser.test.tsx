// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { makeWorkspaceFileDropHandlers } from "./workspaceFileDrop";
import { render } from "../../../test/render";
import {
  type DraggedReference,
  followPointerFileDrag,
  referenceDragProps,
  rememberDraggedFile,
  startReferenceDrag,
  useReferenceDrop,
} from "./referenceDrag";
import {
  threadContextDropTargetProps,
  threadContextDropZoneProps,
  useThreadContextDragGhost,
} from "./threadContextDrag";

const THREAD: DraggedReference = {
  type: "thread",
  environmentId: EnvironmentId.make("environment-local"),
  threadId: ThreadId.make("thread-side"),
  title: "Side chat",
};

function Chat(props: { received: Array<DraggedReference> }) {
  const formRef = useRef<HTMLFormElement | null>(null);
  useReferenceDrop(formRef, (reference) => props.received.push(reference));
  return (
    <>
      <button type="button" data-source="thread" {...referenceDragProps(THREAD)}>
        Side chat
      </button>
      <a data-source="issue" href="https://github.com/acme/app/issues/12">
        Crash on start
      </a>
      <a data-source="page" href="https://example.com/">
        A page
      </a>
      <div {...threadContextDropZoneProps()} data-zone>
        <p data-over>Messages</p>
        <form ref={formRef} {...threadContextDropTargetProps()} />
      </div>
    </>
  );
}

const fire = (element: Element, type: string, dataTransfer: DataTransfer) => {
  const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer });
  element.dispatchEvent(event);
  return event;
};

it("adds a dragged chat, issue or web link to the message, dropped anywhere on the chat", async () => {
  using _drag = { [Symbol.dispose]: startReferenceDrag(document) };
  const received: Array<DraggedReference> = [];
  await using screen = await render(<Chat received={received} />);
  const find = (selector: string) => screen.container.querySelector(selector)!;
  const drag = (source: string) => {
    const transfer = new DataTransfer();
    fire(find(`[data-source=${source}]`), "dragstart", transfer);
    const over = fire(find("[data-over]"), "dragover", transfer);
    const marked = find("[data-zone]").hasAttribute("data-thread-context-over");
    fire(find("[data-over]"), "drop", transfer);
    return { taken: over.defaultPrevented, marked };
  };

  expect(drag("thread")).toEqual({ taken: true, marked: true });
  expect(drag("issue")).toEqual({ taken: true, marked: true });
  expect(drag("page")).toEqual({ taken: true, marked: true });
  expect(received).toEqual([
    THREAD,
    { type: "link", url: "https://github.com/acme/app/issues/12", title: "Crash on start" },
    { type: "link", url: "https://example.com/", title: "A page" },
  ]);
  expect(find("[data-zone]").hasAttribute("data-thread-context-over")).toBe(false);
});

it("carries a file as the app's chip until the pointer leaves the window", async () => {
  function Chip() {
    return <output>{useThreadContextDragGhost()?.title}</output>;
  }
  const received: Array<DraggedReference> = [];
  const onLeave = vi.fn();
  await using screen = await render(
    <>
      <Chat received={received} />
      <Chip />
    </>,
  );
  const file = {
    type: "file",
    environmentId: EnvironmentId.make("environment-local"),
    path: "docs/plan.md",
  } as const;
  const over = screen.container.querySelector("[data-over]")!;
  const { left, top } = over.getBoundingClientRect();
  const point = (type: string, x: number) =>
    over.dispatchEvent(
      new PointerEvent(type, { bubbles: true, clientX: x, clientY: top + 2, buttons: 1 }),
    );
  const start = () =>
    screen.container
      .querySelector("[data-source=page]")!
      .addEventListener("dragstart", (event) => followPointerFileDrag(event, file, true, onLeave), {
        once: true,
      });
  const chip = screen.getByRole("status");

  start();
  fire(screen.container.querySelector("[data-source=page]")!, "dragstart", new DataTransfer());
  point("pointermove", left + 2);
  await expect.element(chip).toHaveTextContent("plan.md");
  point("pointerup", left + 2);
  expect(received).toEqual([file]);
  expect(onLeave).not.toHaveBeenCalled();

  start();
  fire(screen.container.querySelector("[data-source=page]")!, "dragstart", new DataTransfer());
  point("pointermove", left + 2);
  point("pointermove", -5);
  expect(onLeave).toHaveBeenCalledOnce();
  await expect.element(chip).toHaveTextContent("");
  point("pointerup", left + 2);
  expect(received).toHaveLength(1);
});

it("only treats the returning native file as a reference and leaves later attachments alone", () => {
  using _drag = { [Symbol.dispose]: startReferenceDrag(document) };
  const addFiles = vi.fn();
  const addReference = vi.fn();
  const handlers = makeWorkspaceFileDropHandlers({
    addFiles,
    addReference,
    addFolders: vi.fn(),
    setDragActive: vi.fn(),
  });
  const image = new File(["image"], "chart.png", { type: "image/png" });
  const drop = () =>
    handlers.onDrop({
      dataTransfer: { files: [image], types: ["Files"], dropEffect: "copy" },
      relatedTarget: null,
      currentTarget: document.body,
      preventDefault: vi.fn(),
    });
  const environmentId = EnvironmentId.make("environment-local");
  const path = "/repo/chart.png";
  rememberDraggedFile(environmentId, path);
  drop();
  expect(addReference).toHaveBeenCalledExactlyOnceWith({ type: "file", environmentId, path });
  expect(addFiles).not.toHaveBeenCalled();
  drop();
  expect(addFiles).toHaveBeenCalledExactlyOnceWith([image]);
  rememberDraggedFile(environmentId, path);
  document.dispatchEvent(new PointerEvent("pointermove", { buttons: 0 }));
  drop();
  expect(addFiles).toHaveBeenCalledTimes(2);
  expect(addReference).toHaveBeenCalledOnce();
});
