import * as NodeVM from "node:vm";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  routeKeysToFrame,
  routeMouseToFrame,
  sendPageCommand,
  toKeyboardInputEvents,
  trackHostComposition,
} from "./GuestInput.ts";

const makeGuest = ({
  focused,
  focusedDocument = true,
}: {
  readonly focused: boolean;
  readonly focusedDocument?: boolean;
}) => {
  const sendCommand = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (!focusedDocument) {
      if (method === "Runtime.evaluate") {
        return { result: { type: "object", objectId: "cross-site-frame" } };
      }
      if (method === "DOM.describeNode") {
        return { node: { frameId: "cross-site" } };
      }
    }
    // No frame holds the page's focus.
    return { result: { type: "object", subtype: "null", value: null } };
  });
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

  it("stops the guest navigation without stopping its embedder", async () => {
    let guestLoading = true;
    let hostLoading = true;
    const guest = {
      stop: () => {
        guestLoading = false;
      },
    };
    const debuggee = {
      sendCommand: async () => {
        hostLoading = false;
        return {};
      },
    };
    await sendPageCommand(
      guest as unknown as Electron.WebContents,
      debuggee as unknown as Electron.Debugger,
      "Page.stopLoading",
      {},
    );
    expect(guestLoading).toBe(false);
    expect(hostLoading).toBe(true);
  });

  it.each([
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "restore",
    },
    {
      sessionId: "child-frame",
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "restore",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchTouchEvent",
      type: "touchStart",
      outcome: "restore",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "other-field",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "removed",
    },
    {
      sessionId: undefined,
      method: "Input.dispatchMouseEvent",
      type: "mousePressed",
      outcome: "failure",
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

  it.each([{ userClicksStuckTab: false }, { userClicksStuckTab: true }])(
    "keeps the right focus when a sibling press finishes beside a stuck one, user clicks: $userClicksStuckTab",
    async ({ userClicksStuckTab }) => {
      const document = { activeElement: {} as object };
      const composer = {
        isConnected: true,
        focus: () => {
          document.activeElement = composer;
        },
      };
      document.activeElement = composer;
      const context = NodeVM.createContext({ document });
      const host = {
        isDestroyed: () => false,
        executeJavaScript: async (script: string) => NodeVM.runInContext(script, context),
      };
      const previews = new Map(
        [7, 8].map((id) => [id, { tagName: "WEBVIEW", getWebContentsId: () => id }]),
      );
      const stuckPressFocused = Promise.withResolvers<void>();
      const stuckPressEnds = Promise.withResolvers<void>();
      const press = (id: number) => {
        const debuggee = {
          sendCommand: async () => {
            document.activeElement = previews.get(id)!;
            if (id === 7) {
              stuckPressFocused.resolve();
              await stuckPressEnds.promise;
            } else if (userClicksStuckTab) {
              document.activeElement = previews.get(7)!;
            }
            return {};
          },
        };
        return sendPageCommand(
          { id, focusedFrame: null, hostWebContents: host } as unknown as Electron.WebContents,
          debuggee as unknown as Electron.Debugger,
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: 10, y: 10, button: "left" },
        );
      };
      // A press held open, as by a page's confirm() on mousedown, must not block or win focus.
      const stuck = press(7);
      await stuckPressFocused.promise;
      await press(8);
      const expected = userClicksStuckTab ? previews.get(7) : composer;
      expect(document.activeElement).toBe(expected);
      stuckPressEnds.resolve();
      await stuck;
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
    {
      method: "Input.dispatchTouchEvent",
      press: "touchStart",
      release: "touchEnd",
      failPress: false,
    },
    {
      method: "Input.dispatchMouseEvent",
      press: "mousePressed",
      release: "mouseReleased",
      failPress: true,
    },
  ])(
    "keeps $method presses and releases in order behind host IME composition",
    async ({ method, press, release, failPress }) => {
      const captureStarted = Promise.withResolvers<void>();
      const document = Object.assign(new EventTarget(), { activeElement: {} });
      const context = NodeVM.createContext({ document, setTimeout, clearTimeout });
      const events: Array<unknown> = [];
      const guest = {
        id: 7,
        focusedFrame: null,
        hostWebContents: {
          isDestroyed: () => false,
          executeJavaScript: async (script: string) => {
            const result: unknown = NodeVM.runInContext(script, context);
            captureStarted.resolve();
            return result;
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
      await trackHostComposition({
        executeJavaScript: async (script: string) => NodeVM.runInContext(script, context),
      } as unknown as Electron.WebContents);
      document.dispatchEvent(new Event("compositionstart"));
      const pressed = send(press);
      await captureStarted.promise;
      const released = send(release);
      expect(context).not.toHaveProperty("__t3PreviewFocus");
      document.dispatchEvent(new Event("compositionend"));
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

    it("follows a cross-site frame inside another", async () => {
      const guest = makeFramedGuest();
      await guest.click(160, 250);
      expect(guest.input[0]).toEqual({ sessionId: "session-nested", x: 100, y: 102 });
    });

    it("keeps input over the page, a same-site frame or a frame's border on the page", async () => {
      const guest = makeFramedGuest();
      await guest.click(650, 50);
      await guest.click(750, 50);
      await guest.click(5, 95);
      expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(9).fill(undefined));
    });

    it("gives the page an event whose frame never answers its lookup", async () => {
      vi.useFakeTimers();
      try {
        const guest = makeFramedGuest(undefined, "session-cross");
        const stalled = guest.click(75, 116);
        await vi.advanceTimersByTimeAsync(3_000);
        await stalled;
        await guest.click(650, 50);
        expect(guest.input.map(({ sessionId }) => sessionId)).toEqual(Array(6).fill(undefined));
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves wheels, pages without cross-site frames, and shown guests to Chromium", async () => {
      const guest = makeFramedGuest();
      await guest.send({ type: "mouseWheel", x: 75, y: 116, deltaY: 100 }, true);
      await guest.click(75, 116, false);
      const bare = makeFramedGuest(new Map());
      await bare.click(75, 116);
      expect([...guest.lookups, ...bare.lookups]).toEqual([]);
      expect([...guest.input, ...bare.input].map(({ sessionId }) => sessionId)).toEqual(
        Array(7).fill(undefined),
      );
    });
  });

  it("refuses input when a cross-site frame holds the unfocused page's focus", async () => {
    const guest = makeGuest({ focused: false, focusedDocument: false });
    await expect(guest.send("Input.insertText", { text: "secret" })).rejects.toThrow(
      /cross-site frame/,
    );
    expect(guest.webContents.insertText).not.toHaveBeenCalled();
  });

  it("asks before typing into an unfocused guest, once its focus lookup has answered", async () => {
    const guest = makeGuest({ focused: false });
    let held = false;
    const type = () =>
      sendPageCommand(
        guest.webContents as unknown as Electron.WebContents,
        { sendCommand: guest.sendCommand } as unknown as Electron.Debugger,
        "Input.insertText",
        { text: "note" },
        undefined,
        undefined,
        () => {
          if (held) throw new Error("Held");
        },
      );
    const typing = type();
    // The lookup is on its way; the hold starts before it answers.
    held = true;
    await expect(typing).rejects.toThrow("Held");
    expect(guest.webContents.insertText).not.toHaveBeenCalled();
    held = false;
    await type();
    expect(guest.webContents.insertText).toHaveBeenCalledWith("note");
  });

  describe("typing into a frame of a guest the window does not show", () => {
    // Script reads only a same-origin frame's document. A same-site frame shares its parent's
    // process, where DevTools still reaches its document; a cross-site frame has its own.
    type Remote = (value: unknown) => { result: Record<string, unknown> };

    /** Focus runs through a frame of each site to a field; `answer` may take over a command. */
    const makeFocusChain = (
      sites: ReadonlyArray<"same-site" | "cross-site">,
      { missing = false, answer = (_method: string, _remote: Remote): unknown => undefined } = {},
    ) => {
      const commands: Array<string> = [];
      const docs = [...sites, null].map((_, index) => ({
        activeElement: undefined as unknown,
        defaultView: new EventTarget(),
        execCommand: (name: string) => commands.push(`doc${index}:${name}`),
      }));
      // A cross-site frame's session is named after its frame, as its target is.
      const frames = sites.map((site, i) => ({ tagName: "IFRAME", site, frameId: `doc${i + 1}` }));
      frames.forEach((frame, index) => (docs[index]!.activeElement = frame));
      const docOf = (id = "doc0") => docs[Number(id.slice(3))]!;
      const context = NodeVM.createContext({});
      const run = (code: string, document: object) =>
        NodeVM.runInContext(code, Object.assign(context, { document }));
      const handles = new Map<string, unknown>();
      let handleCount = 0;
      const remote: Remote = (value) => {
        if (value === null) return { result: { type: "object", subtype: "null", value } };
        if (typeof value !== "object") return { result: { type: typeof value, value } };
        handles.set(`object-${++handleCount}`, value);
        return { result: { type: "object", objectId: `object-${handleCount}` } };
      };
      const sessionInput: Array<string | undefined> = [];
      const sendCommand = vi.fn(async (m: string, p: Record<string, string>, s?: string) => {
        const answered = answer(m, remote);
        if (answered !== undefined) return answered;
        const self = handles.get(p["objectId"]!) as (typeof frames)[number];
        if (m === "Runtime.evaluate") return remote(run(p["expression"]!, docOf(s)));
        if (m === "Runtime.callFunctionOn")
          return remote(run(`(${p["functionDeclaration"]})`, self).call(self));
        if (m === "Runtime.releaseObject") return handles.delete(p["objectId"]!);
        if (m === "DOM.resolveNode")
          return { object: remote(docOf(`doc${p["backendNodeId"]}`)).result };
        if (m !== "DOM.describeNode") return void sessionInput.push(s);
        const backendNodeId = Number(self.frameId.slice(3));
        const contentDocument = self.site === "same-site" ? { backendNodeId } : undefined;
        return { node: { frameId: self.frameId, contentDocument } };
      });
      // Chromium delivers direct keys to the focused frame, whichever origin; F3's page prevents them.
      const sendInputEvent = vi.fn(({ keyCode }: Electron.KeyboardInputEvent) => {
        const keydown = new Event("keydown", { cancelable: true });
        if (keyCode === "F3") keydown.preventDefault();
        docs.at(-1)!.defaultView.dispatchEvent(keydown);
      });
      const webContents = { focusedFrame: null, insertText: vi.fn(async () => {}), sendInputEvent };
      const contents = webContents as unknown as Electron.WebContents;
      const debuggee = { sendCommand } as unknown as Electron.Debugger;
      const crossSite = frames.filter((frame) => frame.site === "cross-site" && !missing);
      const sessions = new Map(crossSite.map(({ frameId }) => [frameId, frameId]));
      const routeKeys = routeKeysToFrame(debuggee, sessions, () => () => {});
      const rest = [undefined, undefined, undefined, routeKeys] as const;
      const send = (method: string, params: Record<string, unknown>) =>
        sendPageCommand(contents, debuggee, method, params, ...rest);
      return { send, commands, webContents, sessionInput, handles };
    };

    // regression: #18556 direct insertText with a cross-site frame focused crashes the app
    it.each([
      { sites: ["same-site", "same-site"], missing: false, outcome: "direct" },
      { sites: ["same-site", "cross-site"], missing: false, outcome: "doc2" },
      { sites: ["cross-site", "same-site"], missing: false, outcome: "doc1" },
      { sites: ["same-site", "cross-site"], missing: true, outcome: "refused" },
    ] as const)("routes typing through $sites as $outcome", async ({ sites, missing, outcome }) => {
      const guest = makeFocusChain(sites, { missing });
      const sent = guest.send("Input.insertText", { text: "pairing-code" });
      if (outcome === "refused") await expect(sent).rejects.toThrow("cross-site frame");
      else await sent;
      expect(guest.webContents.insertText).toHaveBeenCalledTimes(outcome === "direct" ? 1 : 0);
      expect(guest.sessionInput).toEqual(outcome.startsWith("doc") ? [outcome] : []);
      expect(guest.handles.size).toBe(0);
    });

    it.each([
      ["a thrown", (remote: Remote) => ({ ...remote({}), exceptionDetails: { text: "Uncaught" } })],
      ["a failed", () => Promise.reject(new Error("Target closed"))],
    ])("refuses direct input on %s focus probe", async (_, reply) => {
      const guest = makeFocusChain([], {
        answer: (method, remote) => (method === "Runtime.evaluate" ? reply(remote) : undefined),
      });
      const sent = guest.send("Input.insertText", { text: "x" });
      await expect(sent).rejects.toThrow("cross-site frame");
      expect(guest.webContents.insertText).not.toHaveBeenCalled();
      expect(guest.handles.size).toBe(0);
    });

    it("runs a key's editing commands in the same-site frame that took it, unless prevented", async () => {
      const key = (key: string) => ({ type: "rawKeyDown", key, commands: ["selectAll"] });
      const guest = makeFocusChain(["same-site"]);
      await guest.send("Input.dispatchKeyEvent", key("F2"));
      await guest.send("Input.dispatchKeyEvent", key("F3"));
      expect(guest.commands).toEqual(["doc1:selectAll"]);
      expect(guest.handles.size).toBe(0);
    });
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
