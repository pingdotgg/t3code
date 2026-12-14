import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  routeKeysToFrame,
  routeMouseToFrame,
  sendPageCommand,
  toKeyboardInputEvents,
} from "./GuestInput.ts";

const makeGuest = ({
  focused,
  focusedDocument = true,
}: {
  readonly focused: boolean;
  readonly focusedDocument?: boolean;
}) => {
  const sendCommand = vi.fn(async (method: string, params?: { expression?: string }) =>
    method === "Runtime.evaluate" && params?.expression?.endsWith("!== null")
      ? { result: { value: focusedDocument } }
      : { result: {} },
  );
  const webContents = {
    focusedFrame: focused ? {} : null,
    insertText: vi.fn(async () => {}),
    sendInputEvent: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
  };
  return {
    webContents,
    sendCommand,
    send: (method: string, params: Record<string, unknown>) =>
      sendPageCommand(
        webContents as unknown as Electron.WebContents,
        { sendCommand } as unknown as Electron.Debugger,
        method,
        params,
      ),
  };
};

describe("preview guest input", () => {
  it("types into an unfocused guest's own page, not the app's focused field", async () => {
    const guest = makeGuest({ focused: false });
    await guest.send("Input.insertText", { text: "pairing-code" });
    expect(guest.webContents.insertText).toHaveBeenCalledWith("pairing-code");
    expect(guest.sendCommand).not.toHaveBeenCalledWith("Input.insertText", expect.anything());
  });

  it.each([
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "restore",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "other-field",
    },
  ])(
    "preserves host focus for $method in $sessionId with $outcome",
    async ({ sessionId, method, type, outcome }) => {
      const document = { activeElement: {} as object };
      const composer = {
        isConnected: true,
        focus: () => {
          document.activeElement = composer;
        },
      };
      const preview = { tagName: "WEBVIEW", getWebContentsId: () => 7 };
      const otherField = { tagName: "INPUT" };
      document.activeElement = composer;
      const context = NodeVM.createContext({ document });
      const host = {
        isDestroyed: () => false,
        executeJavaScript: async (script: string) => NodeVM.runInContext(script, context),
      };
      const guest = { id: 7, focusedFrame: null, hostWebContents: host };
      const debuggee = {
        sendCommand: async () => {
          document.activeElement = outcome === "other-field" ? otherField : preview;
          if (outcome === "removed") composer.isConnected = false;
          if (outcome === "failure") throw new Error("Pointer failed");
          return {};
        },
      };
      const result = sendPageCommand(
        guest as unknown as Electron.WebContents,
        debuggee as unknown as Electron.Debugger,
        method,
        { type, x: 10, y: 10, button: "left" },
        sessionId,
      );
      if (outcome === "failure") await expect(result).rejects.toThrow("Pointer failed");
      else await result;
      expect(document.activeElement).toBe(
        outcome === "other-field" ? otherField : outcome === "removed" ? preview : composer,
      );
      expect(Object.keys(context)).toEqual(["document"]);
    },
  );

  it.each([
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      failPress: false,
    },
  ])(
    "keeps $method releases behind presses waiting for host focus, failed press: $failPress",
    async ({ method, press, release, failPress }) => {
      const captureStarted = Promise.withResolvers<void>();
      const finishCapture = Promise.withResolvers<void>();
      const events: Array<unknown> = [];
      const guest = {
        id: 7,
        focusedFrame: null,
        hostWebContents: {
          isDestroyed: () => false,
          executeJavaScript: async () => {
            captureStarted.resolve();
            await finishCapture.promise;
          },
        },
      };
      const debuggee = {
        sendCommand: async (_method: string, params: Record<string, unknown>) => {
          events.push(params["type"]);
          if (failPress && params["type"] === press) throw new Error("Press failed");
          return {};
        },
      };
      const send = (type: string) =>
        sendPageCommand(
          guest as unknown as Electron.WebContents,
          debuggee as unknown as Electron.Debugger,
          method,
          { type },
        );
      const pressed = send(press);
      await captureStarted.promise;
      const released = send(release);
      finishCapture.resolve();
      const results = await Promise.allSettled([pressed, released]);
      expect(results.map((result) => result.status)).toEqual([
        failPress ? "rejected" : "fulfilled",
        "fulfilled",
      ]);
      expect(events).toEqual([press, release]);
    },
  );

  describe("mouse input over a cross-site frame of a guest the window does not show", () => {
    type Box = readonly [left: number, top: number, right: number, bottom: number];
    // Boxes are in each frame's viewport. The page is scrolled 1000px and holds a cross-site
    // frame with a 10px border and a same-site frame; the cross-site frame, scrolled 300px,
    // holds another cross-site frame drawn at half size.
    const documents: Record<
      string,
      {
        readonly ownFrameId: string;
        readonly scroll: { readonly pageX: number; readonly pageY: number };
        readonly owners: ReadonlyArray<{
          border: Box;
          content: Box;
          frameId: string;
          scale?: number;
        }>;
      }
    > = {
      page: {
        ownFrameId: "MAIN",
        scroll: { pageX: 0, pageY: 1000 },
        owners: [
          { border: [0, 89, 620, 409], content: [10, 99, 610, 399], frameId: "CROSS" },
          { border: [700, 0, 900, 200], content: [700, 0, 900, 200], frameId: "SAME" },
        ],
      },
      "session-cross": {
        ownFrameId: "CROSS",
        scroll: { pageX: 0, pageY: 300 },
        owners: [
          {
            border: [100, 100, 300, 300],
            content: [100, 100, 300, 300],
            frameId: "NESTED",
            scale: 0.5,
          },
        ],
      },
      "session-nested": { ownFrameId: "NESTED", scroll: { pageX: 0, pageY: 0 }, owners: [] },
    };
    const quad = (box: Box) => [box[0], box[1], box[2], box[1], box[2], box[3], box[0], box[3]];
    const inside = ([left, top, right, bottom]: Box, x: number, y: number) =>
      x >= left && x < right && y >= top && y < bottom;
    const makeFramedGuest = (
      frameSessions: ReadonlyMap<string, string> = new Map([
        ["CROSS", "session-cross"],
        ["NESTED", "session-nested"],
      ]),
      unansweredLookup?: string,
    ) => {
      const input: Array<{ sessionId: string | undefined; x: unknown; y: unknown }> = [];
      const lookups: Array<{ sessionId: string | undefined; x: unknown; y: unknown }> = [];
      const sendCommand = vi.fn(
        async (method: string, params: Record<string, unknown>, sessionId?: string) => {
          const document = documents[sessionId ?? "page"]!;
          if (method === "Page.getLayoutMetrics") {
            if (sessionId !== undefined && sessionId === unansweredLookup) {
              return new Promise(() => {});
            }
            return { cssLayoutViewport: document.scroll };
          }
          if (method === "DOM.getNodeForLocation") {
            lookups.push({ sessionId, x: params["x"], y: params["y"] });
            // Chromium hit-tests in document coordinates.
            const x = (params["x"] as number) - document.scroll.pageX;
            const y = (params["y"] as number) - document.scroll.pageY;
            const index = document.owners.findIndex(({ border }) => inside(border, x, y));
            return { backendNodeId: index + 1, frameId: document.ownFrameId };
          }
          const owner = document.owners[(params["backendNodeId"] as number) - 1];
          // A miss lands on the document's root element, which names the document's own frame.
          if (method === "DOM.describeNode") {
            return { node: { frameId: owner?.frameId ?? document.ownFrameId } };
          }
          if (method === "DOM.getBoxModel") {
            const [left, top, right, bottom] = owner!.border;
            const scale = owner!.scale ?? 1;
            return {
              model: {
                content: quad(owner!.content),
                border: quad(owner!.border),
                width: (right - left) / scale,
                height: (bottom - top) / scale,
              },
            };
          }
          input.push({ sessionId, x: params["x"], y: params["y"] });
          return {};
        },
      );
      const debuggee = { sendCommand } as unknown as Electron.Debugger;
      const send = (params: Record<string, unknown>, routed: boolean) =>
        sendPageCommand(
          {} as Electron.WebContents,
          debuggee,
          "Input.dispatchMouseEvent",
          params,
          undefined,
          routed ? routeMouseToFrame(debuggee, frameSessions, () => () => {}) : undefined,
        );
      const click = async (x: number, y: number, routed = true) => {
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await send({ type, x, y }, routed);
        }
      };
      return { click, send, input, lookups };
    };

    it("sends it to the frame under the point, at the frame's own coordinates", async () => {
      const guest = makeFramedGuest();
      await guest.click(75.4, 116.5);
      expect(guest.input).toEqual(
        Array.from({ length: 3 }, () => ({ sessionId: "session-cross", x: 65.4, y: 17.5 })),
      );
      // The lookup takes whole document pixels, so it adds each frame's scroll.
      expect(guest.lookups.slice(0, 2)).toEqual([
        { sessionId: undefined, x: 75, y: 1117 },
        { sessionId: "session-cross", x: 65, y: 318 },
      ]);
      guest.input.length = 0;
      await guest.click(160, 299);
      expect(guest.input.at(-1)).toEqual({ sessionId: "session-nested", x: 100, y: 200 });
    });

    it("keeps input over the page, a same-site frame or a frame's border on the page", async () => {
      const guest = makeFramedGuest();
      await guest.click(650, 50);
      await guest.click(750, 50);
      await guest.click(5, 95);
      expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(9).fill(undefined));
    });
  });

  // regression: #55473 typing into a same-site, cross-origin frame was refused as cross-site
  it("types into a same-site cross-origin frame holding an unfocused guest's focus", async () => {
    // Script cannot read a cross-origin frame's document, but Chromium renders a same-site frame
    // in the page's own process: it has no session, and DevTools describes its document.
    const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "Runtime.evaluate") {
        const expression = String(params?.["expression"] ?? "");
        if (expression.endsWith("!== null")) return { result: { type: "boolean", value: false } };
        return { result: { type: "object", subtype: "node", objectId: "focused-iframe" } };
      }
      if (method === "DOM.describeNode") {
        return {
          node: {
            nodeName: "IFRAME",
            frameId: "SAME_SITE",
            contentDocument: { nodeId: 2, backendNodeId: 2, nodeName: "#document" },
          },
        };
      }
      return { result: { type: "object", subtype: "null", value: null } };
    });
    const webContents = { focusedFrame: null, insertText: vi.fn(async () => {}) };
    const debuggee = { sendCommand } as unknown as Electron.Debugger;
    await sendPageCommand(
      webContents as unknown as Electron.WebContents,
      debuggee,
      "Input.insertText",
      { text: "user@example.com" },
      undefined,
      undefined,
      undefined,
      routeKeysToFrame(debuggee, new Map(), () => () => {}),
    );
    expect(webContents.insertText).toHaveBeenCalledWith("user@example.com");
  });
});

describe("CDP key events as Electron input", () => {
  it("sends a key's text as char events after its key down", () => {
    expect(toKeyboardInputEvents({ type: "keyDown", key: "Enter", text: "\r" })).toEqual([
      { type: "rawKeyDown", keyCode: "Enter", modifiers: [] },
      { type: "char", keyCode: "\r", modifiers: [] },
    ]);
    expect(toKeyboardInputEvents({ type: "keyDown", key: "é", text: "é", modifiers: 8 })).toEqual([
      { type: "rawKeyDown", keyCode: "é", modifiers: ["shift"] },
      { type: "char", keyCode: "é", modifiers: ["shift"] },
    ]);
  });

  // regression: #18556 agent typing in a preview tab landed in the app instead of the guest
  it("names arrows and function keys as Electron accelerators", () => {
    expect(toKeyboardInputEvents({ type: "keyUp", key: "ArrowLeft", modifiers: 3 })).toEqual([
      { type: "keyUp", keyCode: "Left", modifiers: ["alt", "control"] },
    ]);
    expect(toKeyboardInputEvents({ type: "rawKeyDown", key: "F12" })).toEqual([
      { type: "rawKeyDown", keyCode: "F12", modifiers: [] },
    ]);
    expect(toKeyboardInputEvents({ type: "rawKeyDown", key: "AudioVolumeUp" })).toEqual([]);
  });
});
