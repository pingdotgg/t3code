import { EnvironmentId } from "@t3tools/contracts";
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn<(target: unknown, handlers: PreviewStreamEvents) => unknown>(),
  sent: [] as PreviewStreamInput[],
  access: { url: "ws://preview.test", token: "test" },
  painted: null as (() => void) | null,
}));

vi.mock(import("@t3tools/client-runtime/preview/server-browser-stream"), async (original) => ({
  ...(await original()),
  createPreviewStreamClient: mocks.createClient as never,
  createPreviewFramePainter: (_canvas, onPainted) => {
    mocks.painted = onPainted ?? null;
    return { paint: () => undefined, stop: () => undefined };
  },
}));

vi.mock(import("~/state/previewStream"), async (original) => ({
  ...(await original()),
  usePreviewStreamAccess: () => mocks.access as never,
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

function setup() {
  mocks.sent.length = 0;
  mocks.painted = null;
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => mocks.sent.push(input),
    stop: () => undefined,
  }));
}

async function renderSurface(controller: PreviewStreamControl["controller"]) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-copy")}
        threadId="thread-copy"
        tabId="tab-copy"
        visible
        followSize={false}
        className="flex-1"
      />,
      { container },
    ),
  );
  await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() =>
    handlers.onControl?.({ canOperate: true, controller, generation: 1, dialog: null }),
  );
  mocks.sent.length = 0;
  const input = container.querySelector("textarea")!;
  const canvas = container.querySelector("canvas")!;
  stack.move();
  return { screen, input, canvas };
}

const keys = () => mocks.sent.filter((input) => input.type === "key");

describe("ServerBrowserSurface clipboard commands", () => {
  it("sends a keyboard Copy or Cut once and leaves menu Copy working after any shortcut", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    await userEvent.click(canvas);
    input.focus();
    const prevented: boolean[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (/^[cx]$/i.test(event.key)) prevented.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", onKeyDown);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

    // An unprevented copy or cut key also makes the browser fire copy or cut: here Chromium's
    // Ctrl key binding, on macOS Electron's menu after the Meta keyup.
    for (const [shortcut, cancels] of [
      ["{Control>}x{/Control}", true],
      ["{Control>}c{/Control}", true],
      ["{Meta>}{x>}{/Meta}{/x}", true],
      ["{Control>}{Shift>}c{/Shift}{/Control}", false],
      ["{Control>}{Alt>}x{/Alt}{/Control}", false],
    ] as const) {
      mocks.sent.length = 0;
      prevented.length = 0;
      await userEvent.keyboard(shortcut);
      expect(prevented, shortcut).toEqual([cancels]);
      expect(keys().filter((key) => /^[cx]$/i.test(key.key)).length, shortcut).toBe(2);
      expect(input.value).toBe("\u200b");

      mocks.sent.length = 0;
      expect(document.execCommand("copy")).toBe(true);
      expect(keys(), shortcut).toEqual([
        { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
        { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      ]);
    }
  });
});

describe("ServerBrowserSurface control", () => {
  const tap = (canvas: HTMLCanvasElement, moveBy = 0) => {
    const { left, top } = canvas.getBoundingClientRect();
    const at = (type: string, offset: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          clientX: left + 20 + offset,
          clientY: top + 20 + offset,
          pointerType: "touch",
          isPrimary: true,
          bubbles: true,
        }),
      );
    at("pointerdown", 0);
    at("pointerup", moveBy);
  };
  const controlInputs = () => mocks.sent.filter((input) => input.type === "takeControl");

  it.each(["agent", "unclaimed"] as const)(
    "takes control on a tap while %s holds it",
    async (controller) => {
      setup();
      const { screen, canvas } = await renderSurface(controller);
      await using _screen = screen;
      tap(canvas);
      expect(controlInputs()).toEqual([{ type: "takeControl" }]);
    },
  );

  it("leaves control alone after a swipe", async () => {
    setup();
    const swiped = await renderSurface("agent");
    await using _swiped = swiped.screen;
    tap(swiped.canvas, 40);
    expect(controlInputs()).toEqual([]);
  });

  it("does not take control from another viewer", async () => {
    setup();
    const { screen, canvas } = await renderSurface("another-viewer");
    await using _screen = screen;
    tap(canvas);
    expect(controlInputs()).toEqual([]);
  });
});

describe("ServerBrowserSurface touch scrolling", () => {
  it("scrolls at the point a pan started, so the server can merge its wheels", async () => {
    setup();
    const { screen, canvas } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onViewport({ width: 400, height: 300 }));
    await act(() => mocks.painted?.());
    canvas.width = 400;
    canvas.height = 300;
    const { left, top } = canvas.getBoundingClientRect();
    const touch = (type: string, y: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          clientX: left + 100,
          clientY: top + y,
          pointerId: 7,
          pointerType: "touch",
          isPrimary: true,
          bubbles: true,
        }),
      );
    const sentWheels = () => mocks.sent.filter((input) => input.type === "wheel");
    touch("pointerdown", 250);
    for (const y of [220, 180, 140, 100]) {
      const before = sentWheels().length;
      touch("pointermove", y);
      await vi.waitFor(() => expect(sentWheels().length).toBeGreaterThan(before));
    }
    touch("pointerup", 100);
    const wheels = sentWheels();
    const scale = 400 / canvas.getBoundingClientRect().width;
    for (const wheel of wheels) {
      expect(wheel).toMatchObject({
        x: expect.closeTo(100 * scale),
        y: expect.closeTo(250 * scale),
      });
    }
  });
});

describe("ServerBrowserSurface frames", () => {
  it("reports a connected stream that never delivers a frame until one arrives", async () => {
    setup();
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId="tab-frames"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(9_999));
    expect(onNoFrames).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    expect(onNoFrames).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not drawing it");

    await act(() => mocks.painted?.());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
