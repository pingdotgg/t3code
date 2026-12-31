// oxlint-disable effecttsgo/global-timers, effecttsgo/global-fetch -- This browser and WebView transport runs without an Effect runtime.
import { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";
import {
  DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE,
  DESKTOP_STREAM_TEXT_MAX_LENGTH,
  PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE,
  PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE,
  type PreviewStreamHostSetup,
  type PreviewViewportSetting,
} from "@t3tools/contracts/preview";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const PREVIEW_STREAM_BASE_PATH = "/api/preview-stream";
/** The host's own desktop, on the same wire as a tab's stream. Resolve its access for this path. */
export const DESKTOP_STREAM_BASE_PATH = "/api/desktop-stream";

export interface PreviewStreamViewport {
  readonly width: number;
  readonly height: number;
}

export type PreviewStreamMouseButton = "none" | "left" | "middle" | "right";

export interface PreviewStreamControl {
  readonly canOperate: boolean;
  readonly controller: "agent" | "you" | "another-viewer" | "unclaimed";
  readonly generation: number;
  readonly dialog: null | {
    readonly dialogId?: string;
    readonly type: string;
    readonly message: string;
    readonly defaultValue: string;
    readonly authChallengeId?: string;
  };
}

export const previewStreamControlLabel = (
  control: PreviewStreamControl | null,
  resolve: M = mSource,
): string =>
  !control
    ? resolve(msg("Connecting..."))
    : !control.canOperate
      ? resolve(msg("Read-only"))
      : control.controller === "you"
        ? resolve(msg("You have control"))
        : control.controller === "agent"
          ? resolve(msg("Agent has control"))
          : control.controller === "another-viewer"
            ? resolve(msg("Another viewer has control"))
            : resolve(msg({ context: "preview stream status, viewing without control" })`Watching`);

const isPreviewStreamDialog = (value: unknown): value is PreviewStreamControl["dialog"] =>
  value === null ||
  (typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    "message" in value &&
    typeof value.message === "string" &&
    "defaultValue" in value &&
    typeof value.defaultValue === "string" &&
    (!("dialogId" in value) || typeof value.dialogId === "string") &&
    (!("authChallengeId" in value) || typeof value.authChallengeId === "string"));

/** Coordinates are page CSS px. */
export type PreviewStreamInput =
  | { readonly type: "takeControl" }
  | { readonly type: "releaseControl" }
  | {
      readonly type: "dialog";
      /** The dialog the person saw; another may have opened since. */
      readonly dialogId?: string | undefined;
      readonly accept: boolean;
      readonly promptText?: string;
      readonly authChallengeId?: string | undefined;
      readonly username?: string;
      readonly password?: string;
    }
  | { readonly type: "viewport"; readonly setting: PreviewViewportSetting }
  | {
      readonly type: "mouse";
      readonly action: "move" | "down" | "up";
      readonly x: number;
      readonly y: number;
      readonly button: PreviewStreamMouseButton;
      /** Pressed buttons: left 1, right 2, middle 4. */
      readonly buttons: number;
      readonly clickCount: number;
      readonly modifiers: number;
    }
  | {
      readonly type: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: number;
    }
  | {
      readonly type: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code: string;
      /** Windows virtual key code (DOM `keyCode`); Enter, Backspace, and arrows need it. */
      readonly keyCode?: number;
      /** Only for printable keys without Ctrl or Meta. */
      readonly text?: string;
      readonly modifiers: number;
    }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "resize"; readonly width: number; readonly height: number }
  | { readonly type: "navigate"; readonly url: string }
  | { readonly type: "history"; readonly delta: -1 | 1 }
  | { readonly type: "reload"; readonly ignoreCache?: boolean }
  | { readonly type: "stopLoading" }
  | { readonly type: "probe"; readonly x: number; readonly y: number }
  | { readonly type: "selectMenu"; readonly id: string; readonly index: number };

export interface PreviewStreamDownload {
  readonly fileName: string;
  readonly sizeBytes: number;
  /** Authenticated with the stream's own access; cookie sessions must send credentials. */
  readonly url: string;
}

export interface PreviewStreamFileChooser {
  readonly multiple: boolean;
  readonly accept: string;
  /** POST multipart `file` parts here; an empty form cancels the page's picker. */
  readonly uploadUrl: string;
  readonly credentials: boolean;
}

const previewStreamUploadUrl = (
  target: Pick<PreviewStreamTabTarget, "access" | "threadId" | "tabId">,
  chooser: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/upload?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      chooser,
    }).toString()}`,
    target.access,
  );

export async function uploadPreviewStreamFiles(
  chooser: PreviewStreamFileChooser,
  files: ReadonlyArray<Blob & { readonly name?: string }>,
): Promise<void> {
  const body = new FormData();
  for (const file of files) body.append("file", file, file.name ?? "file");
  const response = await fetch(chooser.uploadUrl, {
    method: "POST",
    body,
    credentials: chooser.credentials ? "include" : "omit",
  });
  if (!response.ok) throw new Error((await response.text()) || "The upload was refused.");
}

export const previewStreamDownloadUrl = (
  target: Pick<PreviewStreamTabTarget, "access" | "threadId" | "tabId">,
  id: string,
): string =>
  withDeviceHubQuery(
    `${target.access.httpBase}/download?${new URLSearchParams({
      threadId: target.threadId,
      tabId: target.tabId,
      id,
    }).toString()}`,
    target.access,
  );

/** A native select the controller pressed; answer with a `selectMenu` input. Box in page CSS px. */
export interface PreviewStreamSelectMenu {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly disabled: boolean }>;
  readonly selectedIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const isSelectMenuOptions = (value: unknown): value is PreviewStreamSelectMenu["options"] =>
  Array.isArray(value) &&
  value.every(
    (option) =>
      typeof option === "object" &&
      option !== null &&
      typeof option.label === "string" &&
      typeof option.disabled === "boolean",
  );

export interface PreviewStreamProbe {
  readonly x: number;
  readonly y: number;
  readonly editable: boolean;
}

export interface PreviewStreamPointer {
  readonly phase: "move" | "click";
  readonly x: number;
  readonly y: number;
  readonly sequence: number;
}

/**
 * Text in pieces a desktop host takes, which drops a message over its limit: a long paste would
 * type nothing. No piece ends inside a character or between the two halves of a CRLF, which the
 * host would type as two line ends.
 */
function desktopStreamTextPieces(text: string): ReadonlyArray<string> {
  const pieces: Array<string> = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + DESKTOP_STREAM_TEXT_MAX_LENGTH, text.length);
    const last = text.charCodeAt(end - 1);
    const splitsPair = last >= 0xd800 && last <= 0xdbff;
    const splitsLineEnd = last === 0x0d && text.charCodeAt(end) === 0x0a;
    if (end < text.length && (splitsPair || splitsLineEnd)) end -= 1;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

type PreviewStreamKeyInput = Extract<PreviewStreamInput, { readonly type: "key" }>;

const ALT = 1;
const CTRL_OR_META = 2 | 4;
const OPTION_KEY: PreviewStreamKeyInput = {
  type: "key",
  action: "down",
  key: "Alt",
  code: "AltLeft",
  keyCode: 18,
  modifiers: ALT,
};
// Held with Option these say nothing yet of what it is for.
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Meta", "CapsLock"]);

/**
 * An Apple keyboard's Option key composes characters and is a shortcut's Alt, and only the key
 * pressed with it says which: a host holding Alt takes a German layout's `@` (Option+L) as a
 * shortcut. Alt goes down there for anything but an ASCII character. Other composed characters
 * stay shortcuts by their key, so a US layout's Option+F is still Alt+F. A dead key never gets here.
 */
function createDesktopOptionKeys(): {
  readonly map: (input: PreviewStreamInput) => ReadonlyArray<PreviewStreamInput>;
  /** The host let go of every key. */
  readonly reset: () => void;
} {
  // Option as the viewer pressed it, for as long as it is down there.
  let option: PreviewStreamKeyInput | null = null;
  // Whether the host holds Alt for it.
  let held = false;
  // Whether nothing has used it: Option let go of then is a tap of Alt.
  let unused = false;
  const reset = () => {
    option = null;
    held = unused = false;
  };
  const up = (down: PreviewStreamKeyInput): PreviewStreamKeyInput => ({
    ...down,
    action: "up",
    modifiers: down.modifiers & ~ALT,
  });
  const press = (): ReadonlyArray<PreviewStreamInput> => {
    if (!option || held) return [];
    held = true;
    return [option];
  };
  const release = (): ReadonlyArray<PreviewStreamInput> => {
    if (!option || !held) return [];
    held = false;
    return [up(option)];
  };
  const withoutAlt = <Input extends { readonly modifiers: number }>(input: Input): Input =>
    held ? input : { ...input, modifiers: input.modifiers & ~ALT };

  return {
    reset,
    map: (input) => {
      if (input.type === "releaseControl") reset();
      if (input.type === "mouse" || input.type === "wheel") {
        if (!option || (input.modifiers & ALT) === 0) return [input];
        // A move with no button down does nothing with Alt. A drag under way does.
        if (input.type === "mouse" && input.action === "move" && input.buttons === 0)
          return [input];
        unused = false;
        return [...press(), input];
      }
      if (input.type !== "key") return [input];
      if (input.key === "Alt") {
        if (input.action === "down") {
          // Its own repeat, or the other Option key.
          if (option) return [];
          option = input;
          unused = true;
          return [];
        }
        // The other Option key is still down.
        if ((input.modifiers & ALT) !== 0) return [];
        // Option went down unseen, and the host may hold Alt for a click that reported it.
        if (!option) return [input];
        const out = held ? [up(option)] : unused ? [option, up(option)] : [];
        reset();
        return out;
      }
      if ((input.modifiers & ALT) === 0) {
        // Option came up where this viewer could not see it.
        const out = release();
        reset();
        return [...out, input];
      }
      if (input.action === "up" || MODIFIER_KEYS.has(input.key)) return [withoutAlt(input)];
      // Option went down where this viewer could not see it.
      option ??= OPTION_KEY;
      unused = false;
      const composes = (input.modifiers & CTRL_OR_META) === 0 && /^[\x21-\x7e]$/.test(input.key);
      if (composes) return [...release(), withoutAlt(input)];
      // The character is Option's and not the key's own, and a host's layout may have it on
      // another key: a US layout's Option+S is a German key of its own. Chrome reports it with
      // Control held too, as a German layout's @ for Control+Option+L. The host goes by position.
      const optionWrote = input.code !== "" && /^[^a-zA-Z0-9]$/u.test(input.key);
      return [...press(), optionWrote ? { ...input, key: "Unidentified" } : input];
    },
  };
}

export const previewStreamModifiers = (event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): number =>
  (event.altKey ? 1 : 0) |
  (event.ctrlKey ? 2 : 0) |
  (event.metaKey ? 4 : 0) |
  (event.shiftKey ? 8 : 0);

/**
 * Whether a key held with Ctrl or Cmd would edit the hidden input that forwards keys to the page.
 * That edit puts the input's sentinel in its undo history, and undo then types it into the page.
 */
export const previewStreamShortcutEditsInput = (event: {
  readonly key: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): boolean =>
  (event.ctrlKey || event.metaKey) &&
  (event.key === "Backspace" ||
    event.key === "Delete" ||
    (event.key.toLowerCase() === "z" &&
      event.ctrlKey !== event.metaKey &&
      !event.altKey &&
      !event.shiftKey));

interface PreviewStreamTargetOptions {
  readonly access: DeviceHubAccess;
  /** Viewer backing-store size in device px. The server never sends larger frames. */
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** Passive viewers reduce their own access, including automatic control grants. */
  readonly interactive?: boolean;
  /** Starts with frame streaming paused while keeping viewer presence attached. */
  readonly paused?: boolean;
}

export interface PreviewStreamTabTarget extends PreviewStreamTargetOptions {
  readonly threadId: string;
  readonly tabId: string;
  readonly desktop?: false;
}

/**
 * The host's desktop. `access` is resolved for `DESKTOP_STREAM_BASE_PATH`. Connecting takes
 * control from any other viewer, so the client never reconnects on its own: see `onEnded`.
 */
export interface PreviewStreamDesktopTarget extends PreviewStreamTargetOptions {
  readonly desktop: true;
  /** The viewer's keyboard is an Apple one: see `createDesktopOptionKeys`. */
  readonly optionKey?: boolean;
}

export type PreviewStreamTarget = PreviewStreamTabTarget | PreviewStreamDesktopTarget;

export interface PreviewStreamEvents {
  readonly onFrame: (jpeg: ArrayBuffer) => void;
  readonly onViewport: (viewport: PreviewStreamViewport) => void;
  readonly onProbe?: (probe: PreviewStreamProbe) => void;
  readonly onPointer?: (pointer: PreviewStreamPointer) => void;
  readonly onControl?: (control: PreviewStreamControl) => void;
  readonly onClipboard?: (text: string) => void;
  readonly onDownload?: (download: PreviewStreamDownload) => void;
  readonly onPopup?: (tabId: string) => void;
  readonly onFileChooser?: (chooser: PreviewStreamFileChooser | null) => void;
  /** `null` when the page withdraws the menu or the connection that offered it ends. */
  readonly onSelectMenu?: (menu: PreviewStreamSelectMenu | null) => void;
  readonly onConnectedChange: (connected: boolean) => void;
  /** The upgrade was refused; refresh access and start a new client. */
  readonly onUnauthorized: () => void;
  readonly onGone?: () => void;
  readonly onHostSetup?: (setup: PreviewStreamHostSetup) => void;
  /** The server's browser cannot start, or its desktop cannot be shared; `reason` says why. */
  readonly onUnavailable?: (reason: string) => void;
  /**
   * A desktop session is over and stays over until the user connects again: another viewer
   * took it, or the connection dropped and a retry could take it back from someone else.
   */
  readonly onEnded?: (reason: "superseded" | "dropped") => void;
}

export interface PreviewStreamClient {
  readonly send: (input: PreviewStreamInput) => boolean;
  readonly setPaused: (paused: boolean) => void;
  /**
   * Changes the frame size cap on the open connection, since reconnecting drops control.
   * False when the server cannot (an older one, or not connected yet): reconnect instead.
   * A desktop never says so: its cap goes out as soon as the host can take it.
   */
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => boolean;
  readonly stop: () => void;
}

/**
 * All a desktop host has to say. A tab's other messages act on the viewer, such as writing its
 * clipboard or offering a command to run, and no desktop stream gets to do that.
 */
const DESKTOP_MESSAGE_TYPES: ReadonlySet<unknown> = new Set([
  "control",
  "viewport",
  "frameCapSupported",
  "unavailable",
]);

const ACK_MESSAGE = JSON.stringify({ type: "ack" });
const PAUSE_MESSAGE = JSON.stringify({ type: "pause" });
const RESUME_MESSAGE = JSON.stringify({ type: "resume" });
// A desktop host sends a frame or an empty message every second, a still screen included, so
// silence is a dead link that never closed, with this viewer still seeming in control. Two
// checks in a row without one end the session: five to ten seconds. The first message gets
// longer, since a host can take a while to start capturing.
const DESKTOP_SILENCE_CHECK_MS = 5_000;
const DESKTOP_START_TIMEOUT_MS = 30_000;

export function createPreviewStreamClient(
  target: PreviewStreamTarget,
  events: PreviewStreamEvents,
): PreviewStreamClient {
  let paused = target.paused === true;
  let maxWidth = Math.max(1, Math.round(target.maxWidth));
  let maxHeight = Math.max(1, Math.round(target.maxHeight));
  let frameCapSupported = false;
  // A desktop's cap that changed before its host could take one, sent once it can.
  let frameCapPending = false;
  const optionKeys = target.desktop && target.optionKey ? createDesktopOptionKeys() : null;
  const streamUrl = () => {
    const query = new URLSearchParams({
      ...(target.desktop ? {} : { threadId: target.threadId, tabId: target.tabId }),
      maxWidth: String(maxWidth),
      maxHeight: String(maxHeight),
    });
    if (target.interactive === false) query.set("interactive", "false");
    if (paused) query.set("paused", "true");
    return withDeviceHubQuery(`${target.access.wsBase}/ws?${query.toString()}`, target.access);
  };
  let stopped = false;
  let socket: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let silenceTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let control: PreviewStreamControl | null = null;
  let fileChooser: string | null = null;
  let selectMenu: string | null = null;
  // Older servers ignore pause; their latest frame paints on resume so an idle page is not stale.
  let pausedFrame: ArrayBuffer | null = null;

  // The server re-offers a picker still open, under a new id, when this viewer reattaches.
  const withdrawFileChooser = () => {
    if (fileChooser === null) return;
    fileChooser = null;
    events.onFileChooser?.(null);
  };
  // A menu's answer only reaches the server session that offered it.
  const withdrawSelectMenu = () => {
    if (selectMenu === null) return;
    selectMenu = null;
    events.onSelectMenu?.(null);
  };

  const connect = () => {
    if (stopped) return;
    const connectedPaused = paused;
    frameCapSupported = false;
    frameCapPending = false;
    const ws = new WebSocket(streamUrl());
    ws.binaryType = "arraybuffer";
    socket = ws;
    let opened = false;
    let hostSetup: PreviewStreamHostSetup | null = null;
    let unavailable: string | null = null;
    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      opened = true;
      if (paused !== connectedPaused) ws.send(paused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      events.onConnectedChange(true);
    });
    let heard = false;
    let capturing = false;
    const checkSilence = () => {
      if (socket !== ws) return;
      if (!heard) {
        // The close event of a dead link can be minutes away, so this ends the session itself.
        closed(1001, "");
        ws.close();
        return;
      }
      heard = false;
      silenceTimer = setTimeout(checkSilence, DESKTOP_SILENCE_CHECK_MS);
    };
    if (target.desktop) silenceTimer = setTimeout(checkSilence, DESKTOP_START_TIMEOUT_MS);
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        heard = true;
        if (target.desktop && !capturing) {
          capturing = true;
          if (silenceTimer !== null) clearTimeout(silenceTimer);
          silenceTimer = setTimeout(checkSilence, DESKTOP_SILENCE_CHECK_MS);
        }
        failures = 0;
        ws.send(ACK_MESSAGE);
        // An empty message is the server timing the link by its ack.
        if (event.data.byteLength === 0) return;
        if (paused) pausedFrame = event.data;
        else events.onFrame(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof message !== "object" || message === null) return;
      const {
        type,
        x,
        y,
        width,
        height,
        editable,
        canOperate,
        controller,
        generation,
        dialog,
        text,
        id,
        fileName,
        sizeBytes,
        multiple,
        accept,
        phase,
        sequence,
        tabId,
        options,
        selectedIndex,
        message: reason,
      } = message as Record<string, unknown>;
      if (
        target.desktop &&
        (!DESKTOP_MESSAGE_TYPES.has(type) || (type === "control" && dialog !== null))
      ) {
        return;
      }
      if (type === "frameCapSupported") {
        frameCapSupported = true;
        if (frameCapPending) {
          frameCapPending = false;
          ws.send(JSON.stringify({ type: "frameCap", maxWidth, maxHeight }));
        }
      } else if (type === "hostSetup") {
        hostSetup = decodeHostSetup(event.data);
      } else if (type === "unavailable" && typeof reason === "string") {
        unavailable = reason;
      } else if (
        type === "fileChooser" &&
        !target.desktop &&
        typeof id === "string" &&
        typeof multiple === "boolean" &&
        typeof accept === "string"
      ) {
        fileChooser = id;
        events.onFileChooser?.({
          multiple,
          accept,
          uploadUrl: previewStreamUploadUrl(target, id),
          credentials: target.access.credentials,
        });
      } else if (
        type === "selectMenu" &&
        typeof id === "string" &&
        isSelectMenuOptions(options) &&
        typeof selectedIndex === "number" &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof width === "number" &&
        typeof height === "number"
      ) {
        selectMenu = id;
        events.onSelectMenu?.({ id, options, selectedIndex, x, y, width, height });
      } else if (type === "selectMenuClosed" && typeof id === "string") {
        if (selectMenu === id) withdrawSelectMenu();
      } else if (type === "fileChooserClosed" && typeof id === "string") {
        if (fileChooser !== id) return;
        fileChooser = null;
        events.onFileChooser?.(null);
      } else if (
        type === "pointer" &&
        (phase === "move" || phase === "click") &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof sequence === "number"
      ) {
        events.onPointer?.({ phase, x, y, sequence });
      } else if (type === "popup" && typeof tabId === "string") {
        events.onPopup?.(tabId);
      } else if (type === "clipboard" && typeof text === "string") {
        events.onClipboard?.(text);
      } else if (
        type === "download" &&
        !target.desktop &&
        typeof id === "string" &&
        typeof fileName === "string" &&
        typeof sizeBytes === "number"
      ) {
        events.onDownload?.({
          fileName,
          sizeBytes,
          url: previewStreamDownloadUrl(target, id),
        });
      } else if (type === "viewport" && typeof width === "number" && typeof height === "number") {
        failures = 0;
        events.onViewport({ width, height });
      } else if (
        type === "probe" &&
        typeof x === "number" &&
        typeof y === "number" &&
        typeof editable === "boolean"
      ) {
        events.onProbe?.({ x, y, editable });
      } else if (
        type === "control" &&
        typeof canOperate === "boolean" &&
        (controller === "agent" ||
          controller === "you" ||
          controller === "another-viewer" ||
          controller === "unclaimed") &&
        typeof generation === "number" &&
        isPreviewStreamDialog(dialog)
      ) {
        const nextControl: PreviewStreamControl = {
          canOperate,
          controller,
          generation,
          dialog,
        };
        control = nextControl;
        events.onControl?.(nextControl);
      }
    });
    const closed = (code: number, reason: string) => {
      if (socket !== ws) return;
      socket = null;
      if (silenceTimer !== null) clearTimeout(silenceTimer);
      silenceTimer = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      if (opened) events.onConnectedChange(false);
      if (stopped) return;
      if (code === 4404) {
        stopped = true;
        events.onGone?.();
        return;
      }
      if (code === PREVIEW_STREAM_HOST_SETUP_CLOSE_CODE && !target.desktop) {
        stopped = true;
        events.onHostSetup?.(hostSetup ?? decodeHostSetup(reason));
        return;
      }
      if (code === PREVIEW_STREAM_UNAVAILABLE_CLOSE_CODE) {
        stopped = true;
        events.onUnavailable?.(unavailable ?? reason);
        return;
      }
      // Rejected upgrades surface as 1006 before open for both cookies and tickets.
      if (code === 1008 || code === 4401 || (!opened && code === 1006)) {
        stopped = true;
        events.onUnauthorized();
        return;
      }
      if (code === DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE || target.desktop) {
        stopped = true;
        events.onEnded?.(code === DESKTOP_STREAM_SUPERSEDED_CLOSE_CODE ? "superseded" : "dropped");
        return;
      }
      retryTimer = setTimeout(connect, Math.min(500 * 2 ** failures++, 10_000));
    };
    ws.addEventListener("close", (event) => closed(event.code, event.reason));
    ws.addEventListener("error", () => ws.close());
  };

  connect();

  return {
    send: (input) => {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      if (!control?.canOperate) return false;
      if (input.type !== "takeControl" && control.controller !== "you") return false;
      if (target.desktop && input.type === "text") {
        for (const text of desktopStreamTextPieces(input.text)) {
          socket.send(JSON.stringify({ type: "text", text }));
        }
      } else {
        for (const mapped of optionKeys?.map(input) ?? [input]) {
          socket.send(JSON.stringify(mapped));
        }
      }
      return true;
    },
    setPaused: (nextPaused) => {
      if (stopped || paused === nextPaused) return;
      paused = nextPaused;
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(nextPaused ? PAUSE_MESSAGE : RESUME_MESSAGE);
      }
      // A paused host lets go of every key.
      if (nextPaused) optionKeys?.reset();
      const frame = pausedFrame;
      pausedFrame = null;
      if (!nextPaused && frame) events.onFrame(frame);
    },
    setFrameCap: (nextWidth, nextHeight) => {
      nextWidth = Math.max(1, Math.round(nextWidth));
      nextHeight = Math.max(1, Math.round(nextHeight));
      if (stopped || (nextWidth === maxWidth && nextHeight === maxHeight)) return true;
      maxWidth = nextWidth;
      maxHeight = nextHeight;
      if (socket?.readyState === WebSocket.OPEN && frameCapSupported) {
        socket.send(JSON.stringify({ type: "frameCap", maxWidth, maxHeight }));
        return true;
      }
      // Every desktop host takes a cap, and reconnecting for one would end the session.
      frameCapPending = target.desktop === true;
      return frameCapPending;
    },
    stop: () => {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      if (silenceTimer !== null) clearTimeout(silenceTimer);
      const ws = socket;
      socket = null;
      control = null;
      pausedFrame = null;
      withdrawFileChooser();
      withdrawSelectMenu();
      ws?.close();
    },
  };
}

export interface PreviewFramePainter {
  readonly paint: (jpeg: ArrayBuffer) => void;
  readonly stop: () => void;
}

/** One decode at a time, keeping only the latest waiting frame for slow viewers. */
export function createPreviewFramePainter(
  canvas: HTMLCanvasElement,
  onPainted?: () => void,
): PreviewFramePainter {
  const context = canvas.getContext("2d");
  let stopped = false;
  let decoding = false;
  let waiting: ArrayBuffer | null = null;
  const draw = (jpeg: ArrayBuffer) => {
    decoding = true;
    void createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }))
      .then((bitmap) => {
        if (stopped || !context) {
          bitmap.close();
          return;
        }
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        onPainted?.();
      })
      .catch(() => undefined)
      .finally(() => {
        decoding = false;
        const next = waiting;
        waiting = null;
        if (next && !stopped) draw(next);
      });
  };
  return {
    paint: (jpeg) => {
      if (stopped) return;
      if (decoding) waiting = jpeg;
      else draw(jpeg);
    },
    stop: () => {
      stopped = true;
      waiting = null;
    },
  };
}

const decodeHostSetup = (reason: string): PreviewStreamHostSetup => {
  try {
    const value = JSON.parse(reason) as Partial<PreviewStreamHostSetup>;
    if (
      (value.need === "sandbox" || value.need === "libraries") &&
      typeof value.command === "string"
    ) {
      return { need: value.need, command: value.command };
    }
  } catch {}
  return { need: "sandbox", command: "sudo npx t3 browser setup" };
};

export const previewStreamHostSetupMessage = (
  setup: PreviewStreamHostSetup,
  resolve: M = mSource,
) =>
  setup.need === "sandbox"
    ? resolve(
        msg(
          "This server's host blocks the sandbox its browser runs in. Run this once on the host, then try again:",
        ),
      )
    : resolve(
        msg(
          "This server's host is missing libraries its browser needs. Run this once on the host, then try again:",
        ),
      );
