import type { SensorProps } from "@dnd-kit/core";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { fakeTimers } from "../../test/render";
import { SidebarPointerSensor } from "./Sidebar.pointer";

const sensors: SidebarPointerSensor[] = [];

function pointer(type: string, values: PointerEventInit = {}) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: "mouse",
    clientX: 10,
    clientY: 10,
    buttons: 1,
    ...values,
  });
}

function gesture(
  extraOptions: Partial<ConstructorParameters<typeof SidebarPointerSensor>[0]["options"]> = {},
) {
  const callbacks = {
    onStart: vi.fn(),
    onMove: vi.fn(),
    onEnd: vi.fn(),
    onCancel: vi.fn(),
    onAbort: vi.fn(),
    onPending: vi.fn(),
  };
  const onFinish = vi.fn();
  const props = {
    active: "thread",
    event: pointer("pointerdown"),
    options: { distance: 6, onAttach: vi.fn(), onFinish, ...extraOptions },
    ...callbacks,
  } as unknown as SensorProps<ConstructorParameters<typeof SidebarPointerSensor>[0]["options"]>;
  const sensor = new SidebarPointerSensor(props);
  sensors.push(sensor);
  return { sensor, onFinish, ...callbacks };
}

function setup() {
  const stack = new DisposableStack();
  stack.use(fakeTimers());
  stack.defer(() => {
    for (const sensor of sensors.splice(0)) sensor.cancel();
    // Cancelled sensors keep suppressing clicks on the shared document until the next press.
    document.dispatchEvent(pointer("pointerdown"));
    vi.runAllTimers();
  });
  return stack;
}

describe("sidebar pointer lifecycle", () => {
  it("drops context when a zero-button move precedes pointerup", () => {
    using _environment = setup();
    const onDrop = vi.fn((point: { x: number; y: number }) => point.x > 50);
    const drag = gesture({ onMove: (point) => point.x > 50, onDrop });
    document.dispatchEvent(pointer("pointermove", { clientY: 20 }));
    document.dispatchEvent(pointer("pointermove", { clientX: 90, clientY: 30 }));

    // Native desktop releases can report the released button on the final move.
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 94, clientY: 32 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientX: 94, clientY: 32 }));
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 100, clientY: 40 }));

    expect(onDrop).toHaveBeenCalledExactlyOnceWith({ x: 94, y: 32 }, expect.any(PointerEvent));
    expect(drag.onCancel).toHaveBeenCalledOnce();
    expect(drag.onEnd).not.toHaveBeenCalled();
    expect(drag.onFinish).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("holds the release until another window has answered for it", async () => {
    using _environment = setup();
    const answer = Promise.withResolvers<boolean>();
    const drag = gesture({ commitReleasePosition: true, onDrop: () => answer.promise });
    document.dispatchEvent(pointer("pointermove", { clientY: 20 }));
    document.dispatchEvent(pointer("pointermove", { clientY: 40 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientY: 40 }));
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientY: 90 }));

    expect(drag.onEnd).not.toHaveBeenCalled();
    answer.resolve(false);
    await answer.promise;

    expect(drag.onMove).toHaveBeenLastCalledWith({ x: 10, y: 40 });
    expect(drag.onEnd).toHaveBeenCalledOnce();
    expect(drag.onCancel).not.toHaveBeenCalled();
  });

  // regression: #59336 WSLg's X11 reports the press as mouse id 1 but each move as pen id 2
  it("drags when moves arrive under another pointer id than the press", () => {
    using _environment = setup();
    const drag = gesture({ commitReleasePosition: true });
    const pen = { pointerId: 2, pointerType: "pen" };
    document.dispatchEvent(pointer("pointermove", { ...pen, clientY: 20 }));
    document.dispatchEvent(pointer("pointermove", { ...pen, clientY: 40 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientY: 40 }));

    expect(drag.onStart).toHaveBeenCalledOnce();
    expect(drag.onEnd).toHaveBeenCalledOnce();
  });

  it("ignores a pen that pressed on its own while the mouse is held", () => {
    using _environment = setup();
    const drag = gesture();
    const pen = { pointerId: 2, pointerType: "pen" };
    document.dispatchEvent(pointer("pointerdown", { ...pen, clientY: 40 }));
    document.dispatchEvent(pointer("pointermove", { ...pen, clientY: 80 }));
    document.dispatchEvent(pointer("pointerup", { ...pen, buttons: 0, clientY: 80 }));

    expect(drag.onStart).not.toHaveBeenCalled();
  });

  // regression: #22058 a press that never became a drag must keep its click
  it("keeps the click when a zero-button move precedes pointerup before activation", () => {
    using _environment = setup();
    const press = gesture();
    document.dispatchEvent(pointer("pointermove", { clientX: 11 }));
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 12 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientX: 12 }));
    const onClick = vi.fn();
    document.body.addEventListener("click", onClick);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    document.body.removeEventListener("click", onClick);

    expect(press.onCancel).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("suppresses the cancelled pointer's click but not a keyboard one", async () => {
    using _environment = setup();
    const button = document.body.appendChild(document.createElement("button"));
    using _button = { [Symbol.dispose]: () => button.remove() };
    const onClick = vi.fn();
    button.addEventListener("click", onClick);
    gesture();
    document.dispatchEvent(pointer("pointercancel", { buttons: 0 }));

    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(onClick).toHaveBeenCalledOnce();

    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(onClick).toHaveBeenCalledOnce();
  });
});
