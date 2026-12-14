// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-fetch -- A thin adapter to an outside app's debugger socket, driven by IPC callbacks outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../DesktopIpc.ts";
import {
  GROK_BOT_FRAME_CHANNEL,
  GROK_BOT_INPUT_CHANNEL,
  GROK_BOT_START_CHANNEL,
  GROK_BOT_STOP_CHANNEL,
} from "../channels.ts";

/**
 * Shows the user's own Grok Bot app inside Cue: the app runs untouched with Chromium's
 * standard remote-debugging switch, and Cue streams its window and forwards input over CDP.
 */
const APP_PATH = "/Applications/Grok Bot.app";
const PORT = 9333;
const ORIGIN = `http://127.0.0.1:${PORT}`;
// Keep painting while its window sits behind Cue; a hidden (Cmd+H) app still stops.
const LAUNCH_ARGS = [
  `--remote-debugging-port=${PORT}`,
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

const StartPayload = Schema.Struct({
  width: Schema.Int.check(Schema.isBetween({ minimum: 80, maximum: 4_000 })),
  height: Schema.Int.check(Schema.isBetween({ minimum: 80, maximum: 4_000 })),
  scale: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
  restart: Schema.Boolean,
  /** The tab asking; only that tab's stop ends the stream. */
  owner: Schema.String.check(Schema.isMaxLength(64)),
});
const StartResult = Schema.Struct({
  status: Schema.Literals(["streaming", "not-installed", "needs-restart", "error"]),
  message: Schema.optionalKey(Schema.String),
});
// Only input reaches the app; the renderer cannot run other debugger commands.
const InputPayload = Schema.Struct({
  method: Schema.Literals([
    "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent",
    "Input.insertText",
  ]),
  params: Schema.Record(Schema.String, Schema.Unknown),
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function debuggerUp(): Promise<boolean> {
  try {
    return (await fetch(`${ORIGIN}/json/version`, { signal: AbortSignal.timeout(800) })).ok;
  } catch {
    return false;
  }
}

/** A minimized window draws nothing, so bring it back behind the viewer's window. */
function unminimize(viewer: Electron.WebContents | null): void {
  const result = NodeChildProcess.spawnSync("osascript", [
    "-e",
    'tell application "System Events" to tell process "Grok Bot" to set value of attribute "AXMinimized" of every window to false',
  ]);
  if (result.status !== 0 || !viewer || viewer.isDestroyed()) return;
  Electron.BrowserWindow.fromWebContents(viewer)?.focus();
}

function appRunning(): boolean {
  const result = NodeChildProcess.spawnSync("pgrep", ["-f", `${APP_PATH}/Contents/MacOS/`]);
  return result.status === 0;
}

async function launch(restart: boolean): Promise<"ok" | "needs-restart" | "timeout"> {
  if (appRunning()) {
    if (!restart) return "needs-restart";
    NodeChildProcess.spawnSync("osascript", ["-e", 'tell application "Grok Bot" to quit']);
    for (let i = 0; i < 40 && appRunning(); i++) await sleep(250);
  }
  NodeChildProcess.spawn("open", ["-g", "-a", APP_PATH, "--args", ...LAUNCH_ARGS], {
    detached: true,
    stdio: "ignore",
  }).unref();
  for (let i = 0; i < 80; i++) {
    if (await debuggerUp()) return "ok";
    await sleep(250);
  }
  return "timeout";
}

class GrokBotStream {
  private socket: WebSocket | null = null;
  private nextId = 0;
  private viewer: Electron.WebContents | null = null;
  private owner: string | null = null;

  private readonly replies = new Map<number, (result: unknown) => void>();

  private call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return new Promise((resolve) => {
      if (this.socket?.readyState !== WebSocket.OPEN) return resolve(undefined);
      const id = ++this.nextId;
      // A window that is not drawing never answers some commands, such as screenshots.
      const timer = setTimeout(() => {
        this.replies.delete(id);
        resolve(undefined);
      }, 3_000);
      this.replies.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  private emit(frame: { data: string; width: number; height: number }): void {
    if (this.viewer && !this.viewer.isDestroyed()) this.viewer.send(GROK_BOT_FRAME_CHANNEL, frame);
  }

  private send(method: string, params: Record<string, unknown> = {}): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ id: ++this.nextId, method, params }));
    }
  }

  private async connect(): Promise<void> {
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
    const targets = (await (await fetch(`${ORIGIN}/json/list`)).json()) as Array<{
      type: string;
      url: string;
      webSocketDebuggerUrl: string;
    }>;
    const page = targets.find((t) => t.type === "page" && t.url.includes("/renderer/index.html"));
    if (!page) throw new Error("Grok Bot has no window open.");
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("Could not connect to Grok Bot."));
    });
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        method?: string;
        params?: {
          data: string;
          sessionId: number;
          metadata: { deviceWidth: number; deviceHeight: number };
        };
      };
      if (message.id !== undefined) {
        this.replies.get(message.id)?.(message.result);
        this.replies.delete(message.id);
        return;
      }
      if (message.method !== "Page.screencastFrame" || !message.params) return;
      this.send("Page.screencastFrameAck", { sessionId: message.params.sessionId });
      this.emit({
        data: message.params.data,
        width: message.params.metadata.deviceWidth,
        height: message.params.metadata.deviceHeight,
      });
    };
    socket.onclose = () => {
      if (this.socket === socket) this.socket = null;
    };
    this.socket = socket;
  }

  async start(
    input: typeof StartPayload.Type,
    viewer: Electron.WebContents | null,
  ): Promise<typeof StartResult.Type> {
    if (!NodeFS.existsSync(APP_PATH)) return { status: "not-installed" };
    if (!(await debuggerUp())) {
      const launched = await launch(input.restart);
      if (launched === "needs-restart") return { status: "needs-restart" };
      if (launched === "timeout") return { status: "error", message: "Grok Bot did not start." };
    }
    await this.connect();
    unminimize(viewer);
    this.viewer = viewer;
    this.owner = input.owner;
    await this.call("Emulation.setDeviceMetricsOverride", {
      width: input.width,
      height: input.height,
      deviceScaleFactor: input.scale,
      mobile: false,
    });
    this.send("Page.stopScreencast");
    this.send("Page.startScreencast", {
      format: "jpeg",
      quality: 85,
      maxWidth: Math.round(input.width * input.scale),
      maxHeight: Math.round(input.height * input.scale),
    });
    // An idle page paints no new frame after the resize, so send one of the new layout now.
    const shot = (await this.call("Page.captureScreenshot", {
      format: "jpeg",
      quality: 85,
    })) as { data?: string } | undefined;
    if (shot?.data) this.emit({ data: shot.data, width: input.width, height: input.height });
    return { status: "streaming" };
  }

  input(payload: typeof InputPayload.Type): void {
    this.send(payload.method, payload.params);
  }

  stop(owner: string): void {
    // Another chat's tab may have taken the stream over since.
    if (owner !== this.owner) return;
    this.send("Page.stopScreencast");
    this.send("Emulation.clearDeviceMetricsOverride");
    this.viewer = null;
    this.owner = null;
  }
}

const stream = new GrokBotStream();
const senderOf = (event?: DesktopIpc.DesktopIpcInvokeEvent) =>
  event ? (Electron.webContents.fromId(event.sender.id) ?? null) : null;

export const start = DesktopIpc.makeIpcMethod({
  channel: GROK_BOT_START_CHANNEL,
  payload: StartPayload,
  result: StartResult,
  handler: (input, event) =>
    Effect.promise(() =>
      stream.start(input, senderOf(event)).catch((error: unknown) => ({
        status: "error" as const,
        message: error instanceof Error ? error.message : String(error),
      })),
    ),
});

export const input = DesktopIpc.makeIpcMethod({
  channel: GROK_BOT_INPUT_CHANNEL,
  payload: InputPayload,
  result: Schema.Void,
  handler: (payload) => Effect.sync(() => stream.input(payload)),
});

export const stop = DesktopIpc.makeIpcMethod({
  channel: GROK_BOT_STOP_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: (owner) => Effect.sync(() => stream.stop(owner)),
});
