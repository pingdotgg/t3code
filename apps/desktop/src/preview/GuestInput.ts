// CDP input follows shared window focus; send directly to unfocused guests to avoid typing into the app.

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const FOCUS_ROUTED_INPUT = new Set([
  "Input.insertText",
  "Input.dispatchKeyEvent",
  "Input.imeSetComposition",
]);

/** The document holding focus, from `this` document; null past a frame whose document script cannot read. */
const FOCUSED_DOCUMENT = `function () {
  let doc = this;
  for (;;) {
    const active = doc.activeElement;
    if (active?.tagName !== "IFRAME" && active?.tagName !== "FRAME") return doc;
    if (!active.contentDocument) return null;
    doc = active.contentDocument;
  }
}`;

/** The frame element holding focus whose document script cannot read, from `this` document; null if none. */
const FOCUSED_UNREADABLE_FRAME = `function () {
  let doc = this;
  for (;;) {
    const active = doc.activeElement;
    if (active?.tagName !== "IFRAME" && active?.tagName !== "FRAME") return null;
    if (!active.contentDocument) return active;
    doc = active.contentDocument;
  }
}`;

/** Electron runs editing commands only for CDP keys; exclude clipboard commands to preserve the user's clipboard. */
const EDITING_COMMANDS = new Set(["selectAll", "undo", "redo"]);

/** The queued key's keydown watch, read once its key events have reached the page. */
const KEY_DOWN = "globalThis.__t3PreviewKeyDown";

const editingCommands = (params: Record<string, unknown>) =>
  Array.isArray(params["commands"])
    ? params["commands"].filter((command) => EDITING_COMMANDS.has(command))
    : undefined;

const CROSS_SITE_FOCUS_MESSAGE =
  "The page's focus is inside a cross-site frame, which takes typed input only while the preview has focus. Click the field first.";

const ARROW_KEYS: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};
const NAMED_KEYS = new Set([
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "PrintScreen",
]);
const MODIFIER_BITS = [
  [1, "alt"],
  [2, "control"],
  [4, "meta"],
  [8, "shift"],
] as const;

const keyCodeFor = (key: string) => {
  if ([...key].length === 1) return key;
  if (ARROW_KEYS[key]) return ARROW_KEYS[key];
  return NAMED_KEYS.has(key) || /^F(?:[1-9]|1\d|2[0-4])$/u.test(key) ? key : null;
};

/** Electron derives text from keyCode, so typed text needs separate char events. */
export const toKeyboardInputEvents = (
  params: Record<string, unknown>,
): Array<Electron.KeyboardInputEvent> => {
  const bits = typeof params["modifiers"] === "number" ? params["modifiers"] : 0;
  const modifiers = MODIFIER_BITS.flatMap(([bit, name]) => (bits & bit ? [name] : []));
  const text = typeof params["text"] === "string" ? params["text"] : "";
  const chars = [...text].map((char) => ({ type: "char" as const, keyCode: char, modifiers }));
  const keyCode = keyCodeFor(typeof params["key"] === "string" ? params["key"] : "");
  switch (params["type"]) {
    case "keyDown":
      return [...(keyCode ? [{ type: "rawKeyDown" as const, keyCode, modifiers }] : []), ...chars];
    case "rawKeyDown":
    case "keyUp":
      return keyCode ? [{ type: params["type"], keyCode, modifiers }] : [];
    case "char":
      return chars;
    default:
      return [];
  }
};

/**
 * Calls `fn` on a document by handle, or on the page's own when `document` is undefined. A call
 * the page threw from has no result.
 */
const callOnDocument = async (
  debuggee: Electron.Debugger,
  fn: string,
  document: string | undefined,
  sessionId?: string,
) => {
  const reply = (await (document === undefined
    ? debuggee.sendCommand("Runtime.evaluate", { expression: `(${fn}).call(document)` }, sessionId)
    : debuggee.sendCommand(
        "Runtime.callFunctionOn",
        { objectId: document, functionDeclaration: fn },
        sessionId,
      ))) as {
    readonly result?: {
      readonly type?: string;
      readonly subtype?: string;
      readonly objectId?: string;
    };
    readonly exceptionDetails?: unknown;
  };
  if (reply.exceptionDetails === undefined) return reply.result;
  releaseObject(debuggee, reply.result?.objectId, sessionId);
  return undefined;
};

const releaseObject = (debuggee: Electron.Debugger, objectId?: string, sessionId?: string) => {
  if (objectId === undefined) return;
  debuggee.sendCommand("Runtime.releaseObject", { objectId }, sessionId).catch(() => {});
};

/** Host focus shared by the presses in flight in one window, so a later press keeps the field an earlier one saved. */
const HOST_FOCUS = "globalThis.__t3PreviewFocus";

const HOST_COMPOSITION = "globalThis.__t3PreviewComposition";

const COMPOSING_MESSAGE =
  "The app's text input is still composing with an input method. Retry the pointer action.";

/** Installed on each host document, so a press can wait out a composition already under way. */
export const trackHostComposition = (host: Electron.WebContents) =>
  host.executeJavaScript(`(() => {
    const finish = () => {
      ${HOST_COMPOSITION}?.resolve();
      delete ${HOST_COMPOSITION};
    };
    document.addEventListener("compositionstart", () => {
      finish();
      ${HOST_COMPOSITION} = Promise.withResolvers();
    }, true);
    document.addEventListener("compositionend", finish, true);
    document.addEventListener("blur", finish, true);
  })()`);

/** Set while this module sends the agent's keys, which the user's keys must not be mistaken for. */
let sendingAgentKeys = false;

const userKeyEvents = (input: Electron.Input) => {
  const modifiers =
    (input.alt ? 1 : 0) | (input.control ? 2 : 0) | (input.meta ? 4 : 0) | (input.shift ? 8 : 0);
  const printable = [...input.key].length === 1 && !input.control && !input.meta;
  const text = input.key === "Enter" ? "\r" : printable ? input.key : "";
  return toKeyboardInputEvents({ type: input.type, key: input.key, text, modifiers });
};

/**
 * Chromium gives a guest the window's keyboard focus on any press, focus emulation or not. The
 * app takes it back as soon as the guest has it, not once the page has handled the press, and
 * keys typed in between go to the app ahead of any typed after. Refocusing cannot undo the
 * commit a blur forces on an input method, so a press waits for one.
 */
const sendPointerPress = async (
  webContents: Electron.WebContents,
  dispatch: () => Promise<unknown>,
) => {
  const host = webContents.hostWebContents;
  if (!host || host.isDestroyed() || webContents.focusedFrame) return dispatch();
  // Focus in a webview with a press in flight came from that press, so keep the earlier save.
  const holdsField = await host.executeJavaScript(`(async () => {
    const composition = ${HOST_COMPOSITION};
    if (composition) {
      const ended = await Promise.race([
        composition.promise.then(() => true),
        new Promise((resolve) => setTimeout(resolve, 3000, false)),
      ]);
      if (!ended) return "composing";
    }
    const state = (${HOST_FOCUS} ??= { saved: null, presses: [], guard: null });
    if (!state.guard) {
      // The page blurs first; the webview becomes active in a later task, with no event of its own.
      const retake = () => {
        const active = document.activeElement;
        if (state.presses.length === 0 || !state.saved?.isConnected) return;
        if (active === state.saved && !document.hasFocus()) return void setTimeout(retake, 0);
        try {
          if (active?.tagName === "WEBVIEW" && state.presses.includes(active.getWebContentsId())) {
            state.saved.focus({ preventScroll: true });
          }
        } catch {}
      };
      state.guard = (event) => {
        if (event.target === state.saved) setTimeout(retake, 0);
      };
      document.addEventListener("focusout", state.guard, true);
    }
    const active = document.activeElement;
    let pressed = false;
    try {
      pressed = active?.tagName === "WEBVIEW" && state.presses.includes(active.getWebContentsId());
    } catch {}
    if (!pressed) {
      state.saved = active && active !== document.body && active.tagName !== "WEBVIEW" ? active : null;
    }
    state.presses.push(${webContents.id});
    return state.saved !== null;
  })()`);
  if (holdsField === "composing") throw new Error(COMPOSING_MESSAGE);
  const userKeys: Array<Electron.Input> = [];
  let replaying = false;
  const replayUserKeys = () => {
    if (host.isDestroyed()) return;
    replaying = true;
    try {
      for (const input of userKeys.splice(0)) {
        for (const event of userKeyEvents(input)) host.sendInputEvent(event);
      }
    } finally {
      replaying = false;
    }
  };
  const divertUserKey = (event: Electron.Event, input: Electron.Input) => {
    if (sendingAgentKeys || input.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    userKeys.push(input);
  };
  // A key reaching the app means it has focus back; the ones the guest took are sent ahead of it.
  const keepKeyOrder = () => {
    if (!replaying) replayUserKeys();
  };
  if (holdsField === true) {
    webContents.on("before-input-event", divertUserKey);
    host.on("before-input-event", keepKeyOrder);
  }
  try {
    return await dispatch();
  } finally {
    try {
      if (!host.isDestroyed()) {
        // Membership check: a host reload starts a new state without this press.
        await host.executeJavaScript(`(() => {
          const state = ${HOST_FOCUS};
          const index = state ? state.presses.indexOf(${webContents.id}) : -1;
          if (index < 0) return;
          state.presses.splice(index, 1);
          if (state.presses.length === 0) {
            document.removeEventListener("focusout", state.guard, true);
            delete ${HOST_FOCUS};
          }
          const current = document.activeElement;
          try {
            if (state.saved?.isConnected && current?.tagName === "WEBVIEW" &&
                current.getWebContentsId() === ${webContents.id}) state.saved.focus({ preventScroll: true });
          } catch {}
        })()`);
      }
    } finally {
      if (holdsField === true) {
        webContents.off("before-input-event", divertUserKey);
        host.off("before-input-event", keepKeyOrder);
        replayUserKeys();
      }
    }
  }
};

/** Calls `listener` once the frame session detaches, at once if it already has; returns a stop. */
export type FrameDetachWatch = (sessionId: string, listener: () => void) => () => void;

interface FrameRoute {
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
  readonly onDetach: FrameDetachWatch;
}

/** Moves a page point into the cross-site frame under it, if one has a session; null when none does. */
export type PointerRoute = (params: Record<string, unknown>) => Promise<FrameRoute | null>;

const FRAME_GONE_MESSAGE =
  "The frame went away before it took this input. Check the page before retrying.";

const MAX_FRAME_DEPTH = 8;
const ROUTE_DEADLINE = "1 second";

/**
 * Chromium picks a pointer event's frame by hit-testing what the window composites, so on a
 * guest the window does not show, input over a cross-site frame lands on the page instead.
 * That frame's own session takes the event at frame-local coordinates.
 */
export const routeMouseToFrame =
  (
    debuggee: Electron.Debugger,
    frameSessions: ReadonlyMap<string, string>,
    onDetach: FrameDetachWatch,
  ): PointerRoute =>
  async (params) => {
    // A wheel over a frame that cannot scroll would no longer reach the page behind it.
    if (params["type"] === "mouseWheel" || frameSessions.size === 0) return null;
    // Chromium never answers a lookup on a frame that detaches mid-navigation; the page takes it.
    const routed = await Effect.runPromise(
      Effect.promise(() => locateFrame(debuggee, frameSessions, params)).pipe(
        Effect.timeoutOption(ROUTE_DEADLINE),
        Effect.map(Option.getOrNull),
      ),
    );
    if (!routed || ![...frameSessions.values()].includes(routed.sessionId)) return null;
    return { ...routed, onDetach };
  };

/**
 * Finds the cross-site frame holding an unfocused guest's focus, if it has a session; null when
 * none does. `initialFrameId` names the page's own cross-site frame on that path, once known.
 */
export type KeyRoute = (
  params: Record<string, unknown>,
  initialFrameId?: string,
) => Promise<FrameRoute | null>;

/**
 * Direct input cannot reach a cross-site frame, and the page session's CDP keys follow window
 * focus into the app. The focused frame's own session delivers them to that frame.
 */
export const routeKeysToFrame =
  (
    debuggee: Electron.Debugger,
    frameSessions: ReadonlyMap<string, string>,
    onDetach: FrameDetachWatch,
  ): KeyRoute =>
  async (params, initialFrameId) => {
    if (frameSessions.size === 0) return null;
    const sessionId = await Effect.runPromise(
      Effect.promise(() => locateFocusedFrame(debuggee, frameSessions, initialFrameId)).pipe(
        Effect.timeoutOption(ROUTE_DEADLINE),
        Effect.map(Option.getOrNull),
      ),
    );
    if (!sessionId) return null;
    const commands = editingCommands(params);
    return { params: commands ? { ...params, commands } : params, sessionId, onDetach };
  };

/**
 * Where a session's focus ends: in a document script can follow it from (a handle to release, or
 * undefined for the page's own), or in a frame another process renders.
 */
type FocusEnd =
  | { readonly document: string | undefined }
  | { readonly frameId: string | undefined };

/**
 * Script cannot read a cross-origin frame's document, but while the frame shares its parent's
 * process, as a same-site one does, DevTools still reaches it and so does direct input. Any
 * answer but the walk's own null leaves focus unproven, and ends at no frame.
 */
const walkFocus = async (debuggee: Electron.Debugger, sessionId?: string): Promise<FocusEnd> => {
  let document: string | undefined;
  try {
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
      const result = await callOnDocument(debuggee, FOCUSED_UNREADABLE_FRAME, document, sessionId);
      const objectId = result?.objectId;
      if (objectId === undefined) {
        if (result?.type !== "object" || result.subtype !== "null") break;
        const end = { document };
        document = undefined; // The caller releases it.
        return end;
      }
      const { node } = (await debuggee
        .sendCommand("DOM.describeNode", { objectId }, sessionId)
        .finally(() => releaseObject(debuggee, objectId, sessionId))) as {
        readonly node: {
          readonly frameId?: string;
          readonly contentDocument?: { readonly backendNodeId: number };
        };
      };
      // DevTools describes only a document this process renders.
      if (node.contentDocument === undefined) return { frameId: node.frameId };
      const { object } = (await debuggee.sendCommand(
        "DOM.resolveNode",
        { backendNodeId: node.contentDocument.backendNodeId },
        sessionId,
      )) as { readonly object: { readonly objectId?: string } };
      releaseObject(debuggee, document, sessionId);
      document = object.objectId;
      if (document === undefined) break;
    }
  } catch {
    // A frame that went away mid-walk leaves focus unproven too.
  } finally {
    releaseObject(debuggee, document, sessionId);
  }
  return { frameId: undefined };
};

const locateFocusedFrame = async (
  debuggee: Electron.Debugger,
  frameSessions: ReadonlyMap<string, string>,
  initialFrameId: string | undefined,
) => {
  // A cross-site frame's target id is its frame id.
  let sessionId = initialFrameId === undefined ? undefined : frameSessions.get(initialFrameId);
  if (initialFrameId !== undefined && sessionId === undefined) return null;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    const end = await walkFocus(debuggee, sessionId);
    if ("document" in end) {
      releaseObject(debuggee, end.document, sessionId);
      return sessionId ?? null;
    }
    const frameSession = end.frameId === undefined ? undefined : frameSessions.get(end.frameId);
    if (frameSession === undefined) return null;
    sessionId = frameSession;
  }
  return null;
};

/** Chromium can drop the reply to input on a frame that detaches before acknowledging it. */
const sendToFrame = (debuggee: Electron.Debugger, method: string, route: FrameRoute) =>
  new Promise<unknown>((resolve, reject) => {
    let gone = false;
    const stop = route.onDetach(route.sessionId, () => {
      gone = true;
      reject(new Error(FRAME_GONE_MESSAGE));
    });
    if (gone) return;
    debuggee.sendCommand(method, route.params, route.sessionId).then(resolve, reject).finally(stop);
  });

const quadBounds = (quad: ReadonlyArray<number>) => {
  const xs = quad.filter((_, index) => index % 2 === 0);
  const ys = quad.filter((_, index) => index % 2 === 1);
  return {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
};

const locateFrame = async (
  debuggee: Electron.Debugger,
  frameSessions: ReadonlyMap<string, string>,
  params: Record<string, unknown>,
) => {
  const { x: pointerX, y: pointerY } = params;
  if (typeof pointerX !== "number" || typeof pointerY !== "number") return null;
  let x = pointerX;
  let y = pointerY;
  let sessionId: string | undefined;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
    try {
      const { cssLayoutViewport: scroll } = (await debuggee.sendCommand(
        "Page.getLayoutMetrics",
        {},
        sessionId,
      )) as { readonly cssLayoutViewport: { readonly pageX: number; readonly pageY: number } };
      // The lookup takes whole document pixels; the event and box model use the viewport.
      const { backendNodeId } = (await debuggee.sendCommand(
        "DOM.getNodeForLocation",
        {
          x: Math.round(x + scroll.pageX),
          y: Math.round(y + scroll.pageY),
          includeUserAgentShadowDOM: true,
        },
        sessionId,
      )) as { readonly backendNodeId: number };
      const { node } = (await debuggee.sendCommand(
        "DOM.describeNode",
        { backendNodeId },
        sessionId,
      )) as { readonly node: { readonly frameId?: string } };
      // A cross-site frame's target id is its frame id; a same-site frame has no session,
      // and a document's own root element names the frame it is already in.
      const frameSession = node.frameId === undefined ? undefined : frameSessions.get(node.frameId);
      if (frameSession === undefined || frameSession === sessionId) break;
      const { model } = (await debuggee.sendCommand(
        "DOM.getBoxModel",
        { backendNodeId },
        sessionId,
      )) as {
        readonly model: {
          readonly content: ReadonlyArray<number>;
          readonly border: ReadonlyArray<number>;
          readonly width: number;
          readonly height: number;
        };
      };
      const content = quadBounds(model.content);
      const border = quadBounds(model.border);
      // The frame owner's border and padding belong to the page.
      if (x < content.left || x >= content.right || y < content.top || y >= content.bottom) break;
      // Quads are drawn after CSS transforms; width and height are the owner's untransformed size.
      x = ((x - content.left) * model.width) / (border.right - border.left);
      y = ((y - content.top) * model.height) / (border.bottom - border.top);
      sessionId = frameSession;
    } catch {
      break;
    }
  }
  return sessionId === undefined ? null : { params: { ...params, x, y }, sessionId };
};

const pointerCommands = new WeakMap<Electron.WebContents, Promise<unknown>>();

/** Focus capture crosses processes; later pointer events must not overtake the press. */
const sendPointerCommand = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  method: string,
  params: Record<string, unknown>,
  sessionId: string | undefined,
  route: PointerRoute | undefined,
  beforeDispatch: (() => void) | undefined,
) => {
  const previous = pointerCommands.get(webContents) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      const routed = route && sessionId === undefined ? await route(params) : null;
      const dispatch = () => {
        beforeDispatch?.();
        return routed
          ? sendToFrame(debuggee, method, routed)
          : debuggee.sendCommand(method, params, sessionId);
      };
      return params["type"] === "mousePressed" || params["type"] === "touchStart"
        ? sendPointerPress(webContents, dispatch)
        : dispatch();
    });
  pointerCommands.set(webContents, current);
  try {
    return await current;
  } finally {
    if (pointerCommands.get(webContents) === current) pointerCommands.delete(webContents);
  }
};

const keyCommands = new WeakMap<Electron.WebContents, Promise<unknown>>();

/**
 * Electron's input skips a key's editing commands, so they run here unless the page prevented
 * its keydown, as Chromium does. Keys queue so each reads only its own keydown.
 */
const sendKeyCommand = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  params: Record<string, unknown>,
  beforeDispatch: (() => void) | undefined,
) => {
  const commands = editingCommands(params) ?? [];
  const previous = keyCommands.get(webContents) ?? Promise.resolve();
  // A cross-origin frame's document is reached by handle, and its watch lives in that frame.
  let document: string | undefined;
  const current = previous
    .catch(() => {})
    .then(async () => {
      // The window's capture listener sees the keydown before any page listener can stop it.
      if (commands.length > 0) {
        const focus = await walkFocus(debuggee);
        // Focus can move into a cross-site frame while the key waits.
        if (!("document" in focus)) throw new Error(CROSS_SITE_FOCUS_MESSAGE);
        document = focus.document;
        await callOnDocument(
          debuggee,
          `function () { const view = (${FOCUSED_DOCUMENT}).call(this)?.defaultView; if (!view) return 0;
            const watch = { view, event: null, listener: (event) => { watch.event ??= event; } };
            ${KEY_DOWN} = watch; view.addEventListener("keydown", watch.listener, true); return 0; }`,
          document,
        );
      }
      const release = `(() => { const watch = ${KEY_DOWN}; delete ${KEY_DOWN};
        watch?.view.removeEventListener("keydown", watch.listener, true); return watch; })()`;
      try {
        beforeDispatch?.();
        sendingAgentKeys = true;
        try {
          for (const event of toKeyboardInputEvents(params)) webContents.sendInputEvent(event);
        } finally {
          sendingAgentKeys = false;
        }
      } catch (error) {
        if (commands.length > 0) {
          await callOnDocument(debuggee, `function () { ${release}; return 0; }`, document).catch(
            () => {},
          );
        }
        throw error;
      }
      // Runs after the page handles the keys, so the reply also waits for them.
      await callOnDocument(
        debuggee,
        commands.length === 0
          ? "function () { return 0; }"
          : `function () { if (${release}?.event?.defaultPrevented) return 0; const doc = (${FOCUSED_DOCUMENT}).call(this);
              for (const name of ${JSON.stringify(commands)}) doc?.execCommand(name); return 0; }`,
        document,
      );
      return {};
    })
    .finally(() => releaseObject(debuggee, document));
  keyCommands.set(webContents, current);
  try {
    return await current;
  } finally {
    if (keyCommands.get(webContents) === current) keyCommands.delete(webContents);
  }
};

/**
 * Sends one command to the guest's page, keeping reloads and input inside it. Input that waits
 * before it reaches the guest calls `beforeDispatch` once the wait ends, which throws to drop it.
 */
export const sendPageCommand = async (
  webContents: Electron.WebContents,
  debuggee: Electron.Debugger,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
  routeMouse?: PointerRoute,
  beforeDispatch?: () => void,
  routeKeys?: KeyRoute,
): Promise<unknown> => {
  if (method === "Input.dispatchMouseEvent") {
    return sendPointerCommand(
      webContents,
      debuggee,
      method,
      params,
      sessionId,
      routeMouse,
      beforeDispatch,
    );
  }
  if (method === "Input.dispatchTouchEvent") {
    return sendPointerCommand(
      webContents,
      debuggee,
      method,
      params,
      sessionId,
      undefined,
      beforeDispatch,
    );
  }
  if (sessionId !== undefined) return debuggee.sendCommand(method, params, sessionId);
  // Electron's debugger routes Page.reload on a webview to its embedder window.
  if (method === "Page.reload") {
    if (params["ignoreCache"] === true) webContents.reloadIgnoringCache();
    else webContents.reload();
    return {};
  }
  if (method === "Page.stopLoading") {
    webContents.stop();
    return {};
  }
  if (!FOCUS_ROUTED_INPUT.has(method) || webContents.focusedFrame) {
    return debuggee.sendCommand(method, params);
  }
  // Direct input reaches only the page's process; insertText crashes when a cross-site frame has focus.
  const focus = await walkFocus(debuggee);
  if (!("document" in focus)) {
    if (focus.frameId === undefined) throw new Error(CROSS_SITE_FOCUS_MESSAGE);
    const routed = routeKeys ? await routeKeys(params, focus.frameId) : null;
    if (!routed) throw new Error(CROSS_SITE_FOCUS_MESSAGE);
    beforeDispatch?.();
    return sendToFrame(debuggee, method, routed);
  }
  releaseObject(debuggee, focus.document);
  switch (method) {
    case "Input.insertText":
      beforeDispatch?.();
      await webContents.insertText(typeof params["text"] === "string" ? params["text"] : "");
      return {};
    case "Input.dispatchKeyEvent":
      return sendKeyCommand(webContents, debuggee, params, beforeDispatch);
    default:
      throw new Error(`${method} needs the preview to have focus.`);
  }
};
