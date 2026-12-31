import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RemoteDesktopAvailability } from "@t3tools/client-runtime/remote-desktop";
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

import { RemoteDesktopView } from "~/components/remoteDesktop/RemoteDesktopPanel";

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

async function renderSurface(controller: PreviewStreamControl["controller"], desktop = false) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-copy")}
        {...(desktop ? { desktop } : { threadId: "thread-copy", tabId: "tab-copy" })}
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

describe("ServerBrowserSurface as a desktop", () => {
  it("keeps forwarded shortcuts for the desktop and lets go of its input on blur", async () => {
    // Capture phase, as the app's own Mod+S listener is; the surface stops the key after it.
    const pressSave = async () => {
      const seen: KeyboardEvent[] = [];
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "s") seen.push(event);
      };
      window.addEventListener("keydown", onKeyDown, true);
      using _listener = {
        [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown, true),
      };
      await userEvent.keyboard("{Control>}s{/Control}");
      expect(keys().map((key) => `${key.action} ${key.key}`)).toContain("down s");
      return seen.map((event) => event.defaultPrevented);
    };

    setup();
    const tab = await renderSurface("you");
    {
      await using _screen = tab.screen;
      tab.input.focus();
      // A page's shortcut is also this app's, and a page is pasted into from this device.
      expect(await pressSave()).toEqual([false]);
      expect(tab.input.closest("[data-keybinding-capture]")).toBeNull();
      await userEvent.keyboard("{Control>}v{/Control}");
      expect(keys().some((key) => key.key === "v")).toBe(false);
    }

    setup();
    const { screen, input, canvas } = await renderSurface("you", true);
    await using _screen = screen;
    input.focus();
    // Control comes before the first picture, and nothing is typed at a screen not shown yet.
    const typesBlind = async () => {
      mocks.sent.length = 0;
      await userEvent.keyboard("a");
      return mocks.sent.length > 0;
    };
    expect(await typesBlind()).toBe(false);
    await expect.element(screen.getByRole("status")).toHaveTextContent("Connecting...");
    const context = canvas.getContext("2d")!;
    context.fillRect(0, 0, canvas.width, canvas.height);
    await act(() => mocks.painted?.());
    await expect.element(screen.getByRole("status")).toHaveTextContent("You have control");
    expect(await typesBlind()).toBe(true);

    // The host's helper dies: its last picture goes, and a retry waits for a new one.
    const died = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => died.onUnavailable?.("The desktop helper stopped."));
    expect(context.getImageData(0, 0, 1, 1).data[3]).toBe(0);
    await screen.getByRole("button", { name: "Try again" }).click();
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalledTimes(2));
    const retried = mocks.createClient.mock.calls.at(-1)![1];
    await act(() =>
      retried.onControl?.({ canOperate: true, controller: "you", generation: 1, dialog: null }),
    );
    input.focus();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Connecting...");
    expect(await typesBlind()).toBe(false);
    await act(() => mocks.painted?.());
    mocks.sent.length = 0;
    expect(await pressSave()).toEqual([true]);
    expect(input.closest("[data-keybinding-capture]")).toBe(input);

    // The desktop pastes its own clipboard: it gets the key, and this device's text stays here.
    mocks.sent.length = 0;
    await userEvent.keyboard("{Control>}v{/Control}");
    expect(keys().filter((key) => key.key === "v")).toHaveLength(2);
    mocks.sent.length = 0;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "copied on this device");
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
    expect(mocks.sent.some((sent) => sent.type === "text")).toBe(false);
    // Menu Copy has no key held to send, and a bare "c" would type over the selection there.
    expect(document.execCommand("copy")).toBe(true);
    expect(mocks.sent).toEqual([]);

    mocks.sent.length = 0;
    await userEvent.keyboard("{Shift>}");
    input.blur();
    // The host lets go of Shift itself: a release made up here could read as a tap of Alt.
    expect(mocks.sent).toEqual([
      expect.objectContaining({ type: "key", action: "down", key: "Shift" }),
      { type: "releaseControl" },
    ]);

    // A scroll waits for its frame. One with another key held goes as its own, and one still
    // waiting when the viewer lets go is never sent.
    canvas.width = 400;
    canvas.height = 300;
    await act(() => retried.onViewport({ width: 400, height: 300 }));
    const rect = canvas.getBoundingClientRect();
    const scroll = (deltaY: number, ctrlKey: boolean) =>
      canvas.dispatchEvent(
        new WheelEvent("wheel", {
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          deltaY,
          ctrlKey,
          cancelable: true,
        }),
      );
    input.focus();
    mocks.sent.length = 0;
    scroll(10, true);
    scroll(5, true);
    scroll(20, false);
    input.blur();
    expect(mocks.sent).toEqual([
      expect.objectContaining({ type: "wheel", deltaY: 15, modifiers: 2 }),
      { type: "releaseControl" },
    ]);
    // A key sends whatever is still waiting ahead of itself.
    input.focus();
    await userEvent.keyboard("a");
    expect(mocks.sent.filter((sent) => sent.type === "wheel")).toHaveLength(1);
  });
});

describe("RemoteDesktopView", () => {
  it("opens a session only when asked, and never again by itself", async () => {
    setup();
    const environmentId = EnvironmentId.make("environment-desk");
    const view = (visible: boolean, availability: RemoteDesktopAvailability = "available") => (
      <RemoteDesktopView
        environmentId={environmentId}
        visible={visible}
        availability={availability}
        label="Desk"
        hostNote={null}
      />
    );
    // No router: the only link is the Labs one, which this view never reaches.
    await using screen = await render(view(true), { router: false });
    const connect = screen.getByRole("button", { name: "Connect", exact: true });
    const disconnect = screen.getByRole("button", { name: "Disconnect" });
    // The surface opens its stream once it has measured itself, a while after it mounts.
    const opened = (sessions: number) =>
      vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalledTimes(sessions));
    const closed = (sessions: number) =>
      vi.waitFor(() => expect(mocks.stopClient).toHaveBeenCalledTimes(sessions));
    await expect.element(connect).toBeVisible();
    expect(mocks.createClient).not.toHaveBeenCalled();

    await connect.click();
    await opened(1);
    await disconnect.click();
    await expect.element(connect).toBeVisible();
    await closed(1);

    // Leaving the view ends the session for good: coming back waits to be asked.
    await connect.click();
    await opened(2);
    await screen.rerender(view(false));
    await expect.element(disconnect).not.toBeInTheDocument();
    await closed(2);
    await screen.rerender(view(true));
    await expect.element(connect).toBeVisible();
    expect(mocks.createClient).toHaveBeenCalledTimes(2);

    // Another device taking the desktop is said, and is not taken back unasked.
    await connect.click();
    await opened(3);
    await act(() => mocks.createClient.mock.calls.at(-1)![1].onEnded?.("superseded"));
    await expect.element(screen.getByText(/Another device connected/)).toBeVisible();
    expect(mocks.createClient).toHaveBeenCalledTimes(3);
    await screen.getByRole("button", { name: "Reconnect" }).click();
    await opened(4);

    // Losing the Labs switch or the permission ends it too, and regaining it does not resume.
    await screen.rerender(view(true, "forbidden"));
    await expect.element(screen.getByText(/needs terminal access/)).toBeVisible();
    await expect.element(disconnect).not.toBeInTheDocument();
    await screen.rerender(view(true));
    await expect.element(connect).toBeVisible();
    expect(mocks.createClient).toHaveBeenCalledTimes(4);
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
