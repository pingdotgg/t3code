import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  setPaused: vi.fn<(paused: boolean) => void>(),
  setFrameCap: vi.fn<(maxWidth: number, maxHeight: number) => boolean>(),
  stopClient: vi.fn<() => void>(),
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
  mocks.setPaused.mockReset();
  mocks.setFrameCap.mockReset().mockReturnValue(true);
  mocks.stopClient.mockReset();
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => mocks.sent.push(input),
    setPaused: mocks.setPaused,
    setFrameCap: mocks.setFrameCap,
    stop: mocks.stopClient,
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

describe("ServerBrowserSurface accessibility", () => {
  it("lets a reader hit-test a letterboxed control while the agent operates the page", async () => {
    setup();
    const { screen, canvas } = await renderSurface("agent");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    canvas.width = 800;
    canvas.height = 400;
    const page = {
      width: 400,
      height: 200,
      nodes: [
        {
          id: 1,
          role: "button",
          name: "Next passage",
          floating: true,
          lines: [[100, 80, 200, 40, "Next passage"]],
        },
        { id: 2, role: "checkbox", name: "Read", checked: "true", lines: [[0, 0, 20, 20, "Read"]] },
        { id: 3, role: "text", lines: [[5, 150, 200, 20, "<img src=x>"]] },
        {
          id: 5,
          role: "slider",
          name: "Volume",
          value: 150,
          min: 100,
          max: 200,
          lines: [[30, 0, 60, 20, "50%"]],
        },
        { id: 4, role: "text", lines: [[190, 90, 200, 20, "Text beneath the floating menu"]] },
      ],
    } as const;
    await act(() => {
      handlers.onAccessibility?.(page);
      handlers.onViewport(page);
      mocks.painted?.();
    });
    const rect = canvas.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    expect(hit?.textContent).toBe("Next passage");
    expect(hit?.closest('[role="button"]')?.getAttribute("aria-label")).toBe("Next passage");
    hit?.closest<HTMLElement>('[role="button"]')?.click();
    expect(
      canvas.parentElement?.querySelector('[role="checkbox"]')?.getAttribute("aria-checked"),
    ).toBe("true");
    const slider = canvas.parentElement!.querySelector('[role="slider"]')!;
    expect(["now", "min", "max"].map((key) => slider.getAttribute("aria-value" + key))).toEqual([
      "150",
      "100",
      "200",
    ]);
    expect(canvas.parentElement?.querySelector("img")).toBeNull();
    handlers.onAccessibility?.({ ...page, nodes: page.nodes.slice(0, 1) });
    expect(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)).toBe(
      hit,
    );
    expect(mocks.sent).toEqual([]);
    handlers.onAccessibility?.("moving");
    expect(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)).toBe(
      canvas,
    );
    handlers.onAccessibility?.({
      ...page,
      nodes: [{ ...page.nodes[0], lines: [[100, 60, 200, 40, "Next passage"]] }],
    });
    expect(canvas.parentElement?.querySelector('[role="button"] span')).toBe(hit);
    expect(getComputedStyle(hit!).userSelect).toBe("none");
    handlers.onAccessibility?.(null);
    expect(canvas.parentElement?.textContent).toBe("");
    expect(canvas.hasAttribute("aria-hidden")).toBe(false);
  });

  it("keeps Magnifier's reading gesture local and forwards an ordinary click exactly once", async () => {
    setup();
    const snapshot = {
      width: 400,
      height: 200,
      nodes: [{ id: 1, role: "link", level: 2, name: "Go", lines: [[100, 80, 200, 40, "Go"]] }],
    } as const;
    const { screen, canvas, input } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    canvas.width = 400;
    canvas.height = 200;
    await act(() => {
      handlers.onViewport({ width: 400, height: 200 });
      mocks.painted?.();
      handlers.onAccessibility?.(snapshot);
    });
    const link = canvas.parentElement!.querySelector<HTMLElement>('[role="link"]')!;
    expect(link.hasAttribute("aria-level")).toBe(false);
    const heading = link.querySelector('[role="heading"][aria-level="2"]');
    expect(heading?.textContent).toBe("Go");
    const line = heading!.querySelector<HTMLElement>("span")!;
    input.focus();
    await userEvent.keyboard("{Control>}{Alt>}");
    await userEvent.click(line);
    await userEvent.keyboard("{/Alt}{/Control}");
    expect(keys()).toEqual([]);
    expect(document.activeElement).toBe(input);
    // AltGr let go while the page scrolls must not disable the gesture afterwards.
    await userEvent.keyboard("{AltRight>}");
    handlers.onAccessibility?.("moving");
    await userEvent.keyboard("{/AltRight}");
    handlers.onAccessibility?.(snapshot);
    mocks.sent.length = 0;
    await userEvent.keyboard("{Control>}{Alt>}");
    await userEvent.click(line);
    await userEvent.keyboard("{/Alt}{/Control}");
    expect(mocks.sent.filter((e) => e.type === "mouse" && e.action !== "move")).toEqual([]);
    const clicks = () => mocks.sent.filter((e) => e.type === "mouse" && e.action !== "move");
    line.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, altKey: true }));
    expect(clicks()).toEqual([]);
    await userEvent.click(line);
    expect(clicks()).toMatchObject([
      { action: "down", button: "left", x: 200, y: 100 },
      { action: "up", button: "left", x: 200, y: 100 },
    ]);
    await userEvent.keyboard("{Control>}c{/Control}");
    expect(keys().map((k) => k.key)).toEqual(["Control", "c", "c", "Control"]);
    // Screen readers can activate the link via the accessibility API without a pointer.
    // Chromium presses the middle of the link's own box, which must be on its text.
    const wrapped = {
      ...snapshot.nodes[0],
      lines: [
        [300, 80, 60, 20, "Go"],
        [10, 100, 40, 20, "on"],
      ],
    } as const;
    handlers.onAccessibility?.({ ...snapshot, nodes: [wrapped] });
    const pressed = link.getBoundingClientRect();
    expect(
      document.elementFromPoint(pressed.left + pressed.width / 2, pressed.top + pressed.height / 2)
        ?.textContent,
    ).toBe("Go");
    handlers.onAccessibility?.(snapshot);
    link.click();
    expect(clicks().slice(2)).toMatchObject([
      { action: "down", button: "left", x: 200, y: 100 },
      { action: "up", button: "left", x: 200, y: 100 },
    ]);
  });
});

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

describe("ServerBrowserSurface page copies without the async clipboard", () => {
  it("puts text the page copied on the clipboard over plain http", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    // Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    using _restore = {
      [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "clipboard"),
    };
    const copied: string[] = [];
    using _execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
      copied.push((document.activeElement as HTMLTextAreaElement).value);
      return true;
    });

    await act(() => handlers.onClipboard?.("copied from the page"));
    await vi.waitFor(() => expect(copied).toEqual(["copied from the page"]));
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

  it("pauses frame streaming while document.hidden is true without detaching the viewer", async () => {
    setup();
    let hidden = false;
    using _hidden = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-hidden")}
        threadId="thread-hidden"
        tabId="tab-hidden"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalledTimes(1));
    expect(mocks.createClient.mock.calls[0]?.[0]).toMatchObject({ paused: false });
    expect(mocks.stopClient).not.toHaveBeenCalled();

    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));

    hidden = true;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.stopClient).not.toHaveBeenCalled();
    expect(mocks.setPaused).toHaveBeenLastCalledWith(true);

    // Pausing while hidden must not report stalled frames.
    await act(() => vi.advanceTimersByTime(15_000));
    expect(onNoFrames).not.toHaveBeenCalled();

    hidden = false;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.createClient).toHaveBeenCalledTimes(1);
    expect(mocks.setPaused).toHaveBeenLastCalledWith(false);

    // Once resumed without a painted frame, the no-frame timeout arms again.
    await act(() => vi.advanceTimersByTime(10_000));
    expect(onNoFrames).toHaveBeenCalledOnce();
  });

  it("releases held mouse buttons and keys before pausing when document becomes hidden", async () => {
    setup();
    let hidden = false;
    using _hidden = vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    canvas.width = 400;
    canvas.height = 300;
    // Synthetic pointers have no active pointer id to capture.
    canvas.setPointerCapture = () => undefined;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      mocks.painted?.();
      handlers.onViewport({ width: 400, height: 300 });
    });

    const rect = canvas.getBoundingClientRect();
    const startX = rect.left + rect.width / 2;
    const startY = rect.top + rect.height / 2;
    const dragX = startX + 20;
    const dragY = startY + 10;

    let sentAtPause: PreviewStreamInput[] = [];
    mocks.setPaused.mockImplementation((paused) => {
      if (paused) sentAtPause = [...mocks.sent];
    });

    canvas.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: startX,
        clientY: startY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    canvas.dispatchEvent(
      new PointerEvent("pointermove", {
        buttons: 1,
        clientX: dragX,
        clientY: dragY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    input.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Shift",
        code: "ShiftLeft",
        keyCode: 16,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    const downEvent = mocks.sent.find(
      (entry): entry is Extract<PreviewStreamInput, { type: "mouse" }> =>
        entry.type === "mouse" && entry.action === "down",
    );
    expect(downEvent).toMatchObject({ type: "mouse", action: "down", button: "left", buttons: 1 });

    hidden = true;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(mocks.setPaused).toHaveBeenLastCalledWith(true);
    expect(mocks.sent).toEqual(sentAtPause);
    const moveIndex = sentAtPause.findIndex(
      (entry) => entry.type === "mouse" && entry.action === "move",
    );
    const moveBeforePause = sentAtPause[moveIndex] as
      | Extract<PreviewStreamInput, { type: "mouse" }>
      | undefined;
    expect(moveBeforePause).toBeDefined();
    expect(moveBeforePause?.x).not.toBe(downEvent?.x);
    const mouseUpIndex = sentAtPause.findIndex(
      (entry) =>
        entry.type === "mouse" &&
        entry.action === "up" &&
        entry.x === moveBeforePause?.x &&
        entry.y === moveBeforePause?.y &&
        entry.button === "left" &&
        entry.buttons === 0 &&
        entry.clickCount === 1 &&
        entry.modifiers === 0,
    );
    expect(mouseUpIndex).toBeGreaterThan(moveIndex);
    expect(sentAtPause.filter((entry) => entry.type === "key" && entry.action === "up")).toEqual([
      {
        type: "key",
        action: "up",
        key: "Shift",
        code: "ShiftLeft",
        keyCode: 16,
        modifiers: 0,
      },
    ]);

    // Returning and releasing the physical button after hiding must not emit a duplicate mouse-up.
    mocks.sent.length = 0;
    hidden = false;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    canvas.dispatchEvent(
      new PointerEvent("pointerup", {
        button: 0,
        buttons: 0,
        clientX: dragX,
        clientY: dragY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    expect(mocks.sent).toEqual([]);

    // Chorded presses release every held button before pausing.
    sentAtPause = [];
    canvas.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: startX,
        clientY: startY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    canvas.dispatchEvent(
      new PointerEvent("pointermove", {
        buttons: 3,
        clientX: dragX,
        clientY: dragY,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    hidden = true;
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mocks.sent).toEqual(sentAtPause);
    expect(sentAtPause.filter((entry) => entry.type === "mouse" && entry.action === "up")).toEqual([
      {
        type: "mouse",
        action: "up",
        x: moveBeforePause!.x,
        y: moveBeforePause!.y,
        button: "left",
        buttons: 2,
        clickCount: 1,
        modifiers: 0,
      },
      {
        type: "mouse",
        action: "up",
        x: moveBeforePause!.x,
        y: moveBeforePause!.y,
        button: "right",
        buttons: 0,
        clickCount: 1,
        modifiers: 0,
      },
    ]);
  });

  it("retains dialog drafts across reconnects only when the dialog instance ID matches", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;

    const authDialog = {
      dialogId: "dialog-auth-1",
      type: "auth",
      message: "Sign in to preview",
      defaultValue: "",
      authChallengeId: "auth-1",
    };
    const emitControl = async (dialog: PreviewStreamControl["dialog"]) => {
      const handlers = mocks.createClient.mock.calls.at(-1)![1];
      await act(() =>
        handlers.onControl?.({ canOperate: true, controller: "you", generation: 1, dialog }),
      );
    };
    const reconnect = async () => {
      const handlers = mocks.createClient.mock.calls.at(-1)![1];
      await act(() => handlers.onConnectedChange(false));
      await act(() => handlers.onConnectedChange(true));
    };

    await emitControl(authDialog);
    await userEvent.fill(screen.getByRole("textbox", { name: "Username" }), "alice");
    await userEvent.fill(screen.getByLabelText("Password"), "s3cr3t");

    // Reconnecting while the same auth challenge is still open keeps the draft.
    await reconnect();
    await emitControl(authDialog);
    await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("alice");
    await expect.element(screen.getByLabelText("Password")).toHaveValue("s3cr3t");

    // A different auth challenge resets both username and password.
    await emitControl({ ...authDialog, dialogId: "dialog-auth-2", authChallengeId: "auth-2" });
    await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveValue("");
    await expect.element(screen.getByLabelText("Password")).toHaveValue("");

    // JS prompt drafts survive reconnects only for the same dialogId.
    const promptDialog = {
      dialogId: "dialog-prompt-1",
      type: "prompt",
      message: "Enter token",
      defaultValue: "initial",
    };
    await emitControl(promptDialog);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("initial");
    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "draft-token");

    await reconnect();
    await emitControl(promptDialog);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("draft-token");

    // A second prompt with identical message/defaultValue but a new dialogId must NOT inherit the old draft.
    await reconnect();
    await emitControl({ ...promptDialog, dialogId: "dialog-prompt-2" });
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("initial");

    // A prompt without a dialog instance ID never inherits an earlier draft across reconnects,
    // but keeps its draft when control state re-emits on the same connection for an older server.
    const legacyPrompt = { type: "prompt", message: "Enter token", defaultValue: "initial" };
    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "draft-two");
    await reconnect();
    await emitControl(legacyPrompt);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("initial");

    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "legacy-draft");
    await emitControl(legacyPrompt);
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("legacy-draft");

    await emitControl({ type: "prompt", message: "Enter backup code", defaultValue: "other" });
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("other");

    await userEvent.fill(screen.getByRole("textbox", { name: "Dialog response" }), "other-draft");
    await reconnect();
    await emitControl({ type: "prompt", message: "Enter backup code", defaultValue: "other" });
    await expect
      .element(screen.getByRole("textbox", { name: "Dialog response" }))
      .toHaveValue("other");
  });
});

async function growPanel(screen: Awaited<ReturnType<typeof renderSurface>>["screen"]) {
  // Created after the surface's observer, so it is told of the new size after the surface.
  let observed = 0;
  const observer = new ResizeObserver(() => observed++);
  observer.observe(screen.container.querySelector("canvas")!.parentElement!);
  await vi.waitFor(() => expect(observed).toBe(1));
  screen.container.style.width = "800px";
  screen.container.style.height = "600px";
  await vi.waitFor(() => expect(observed).toBe(2));
  observer.disconnect();
  await act(() => vi.advanceTimersByTime(1_000));
}

describe("ServerBrowserSurface frame cap", () => {
  it("keeps its stream connection, and the control it holds, when the panel grows", async () => {
    setup();
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.createClient).toHaveBeenCalledOnce();

    await growPanel(screen);

    expect(mocks.stopClient).not.toHaveBeenCalled();
    expect(mocks.createClient).toHaveBeenCalledOnce();
    expect(mocks.setFrameCap).toHaveBeenCalledOnce();
  });

  it("reconnects with the larger cap when the server cannot change it in place", async () => {
    setup();
    mocks.setFrameCap.mockReturnValue(false);
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.createClient).toHaveBeenCalledOnce();

    await growPanel(screen);

    expect(mocks.stopClient).toHaveBeenCalledOnce();
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
    const [[first], [second]] = mocks.createClient.mock.calls as unknown as [
      [{ maxWidth: number; maxHeight: number }],
      [{ maxWidth: number; maxHeight: number }],
    ];
    expect(second.maxWidth).toBeGreaterThan(first.maxWidth);
    expect(second.maxHeight).toBeGreaterThan(first.maxHeight);
  });
});
