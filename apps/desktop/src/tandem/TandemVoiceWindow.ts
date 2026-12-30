import { TANDEM_CALL_SAMPLE_RATE } from "@t3tools/contracts/tandemCall";
import type { TandemReplyOver } from "@t3tools/contracts/tandemSession";
import * as Electron from "electron";

import { TANDEM_VOICE_CHANNEL } from "../ipc/channels.ts";
import type {
  TandemVoiceFailure,
  TandemVoiceMessage,
  TandemVoiceUpdate,
} from "./TandemVoiceMessages.ts";
import type { CreateTandemWindow } from "./TandemWindow.ts";

const PARTITION = "tandem-voice";
// Chromium gives the microphone only to a secure origin, which a data: page isn't.
const PAGE = "https://tandem-voice.invalid/";
const HTML = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src blob:"><title>Tandem</title>`;

/** Answers every request of the page itself, so nothing it asks for reaches the network. */
function ownSession() {
  const session = Electron.session.fromPartition(PARTITION);
  if (session.protocol.isProtocolHandled("https")) return session;
  session.protocol.handle(
    "https",
    () => new Response(HTML, { headers: { "content-type": "text/html" } }),
  );
  session.setPermissionCheckHandler(
    (_contents, permission, _origin, { mediaType }) =>
      permission === "media" && mediaType !== "video",
  );
  session.setPermissionRequestHandler((_contents, permission, answer, details) => {
    const kinds = "mediaTypes" in details ? details.mediaTypes : undefined;
    answer(permission === "media" && kinds?.every((kind) => kind === "audio") === true);
  });
  return session;
}

/** The hidden page with the live session's microphone and speaker, made again after a crash. */
export class TandemVoiceWindow {
  private window: Electron.BrowserWindow | undefined;
  private waiting: TandemVoiceUpdate[] | undefined;
  private turn: number | null = null;
  private readonly create: CreateTandemWindow;
  private readonly preload: string;
  private readonly onAudio: (turn: number, pcm: Uint8Array) => void;
  private readonly onFailure: (turn: number, why: TandemVoiceFailure) => void;
  private readonly onReplyOver: (turn: number | undefined, cut?: TandemReplyOver["cut"]) => void;
  /** The numbered reply the page has. */
  private reply: number | undefined;

  constructor(
    create: CreateTandemWindow,
    preload: string,
    onAudio: (turn: number, pcm: Uint8Array) => void,
    onFailure: (turn: number, why: TandemVoiceFailure) => void,
    onReplyOver: (turn: number | undefined, cut?: TandemReplyOver["cut"]) => void,
  ) {
    this.create = create;
    this.preload = preload;
    this.onAudio = onAudio;
    this.onFailure = onFailure;
    this.onReplyOver = onReplyOver;
  }

  /** Ahead of the first press, whose first words would wait for it. */
  open() {
    if (this.window !== undefined) return;
    const window = this.create({
      title: "Tandem",
      show: false,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        preload: this.preload,
        session: ownSession(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        autoplayPolicy: "no-user-gesture-required",
      },
    });
    this.window = window;
    this.waiting = [];
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    const listener = (event: Electron.IpcMainEvent, message: TandemVoiceMessage) => {
      if (this.window !== window || event.sender !== window.webContents) return;
      if (event.senderFrame !== window.webContents.mainFrame) return;
      if (message.type === "audio") this.onAudio(message.turn, message.pcm);
      else if (message.type === "reply-over") this.replyOver(message.reply, message.cut);
      else if (message.turn === this.turn) this.fail(message.why);
    };
    Electron.ipcMain.on(TANDEM_VOICE_CHANNEL, listener);
    window.once("closed", () => {
      Electron.ipcMain.removeListener(TANDEM_VOICE_CHANNEL, listener);
      if (this.window !== window) return;
      this.window = undefined;
      this.fail("failed");
      if (this.reply !== undefined) this.replyOver(this.reply);
    });
    window.webContents.once("render-process-gone", () => window.destroy());
    window.webContents.once("did-finish-load", () => {
      const waiting = this.waiting ?? [];
      this.waiting = undefined;
      for (const update of waiting) this.send(update);
    });
    // Rejects only when the window is destroyed first.
    void window.loadURL(PAGE).catch(() => {});
  }

  capture(turn: number | null) {
    this.turn = turn;
    if (turn !== null) this.open();
    this.send({ type: "capture", turn, rate: TANDEM_CALL_SAMPLE_RATE });
  }

  play(pcm: Uint8Array, rate: number, first: boolean, reply?: number) {
    this.open();
    if (first) this.reply = reply;
    this.send({ type: "play", pcm, rate, first, reply });
  }

  endReply(reply: number, cut: boolean) {
    // A page that crashed or never opened has nothing left to say.
    if (this.window === undefined) this.replyOver(reply);
    else this.send({ type: "reply-end", reply, cut });
  }

  hush(by: NonNullable<TandemReplyOver["cut"]>) {
    if (this.window !== undefined) this.send({ type: "hush", by });
    // The first reply can be on its way here before there is a page.
    else if (by === "user") this.replyOver(undefined, by);
  }

  chime(which: "start" | "end") {
    this.open();
    this.send({ type: "chime", which });
  }

  destroy() {
    const { window } = this;
    this.window = undefined;
    this.turn = null;
    window?.destroy();
    if (this.reply !== undefined) this.replyOver(this.reply);
  }

  private replyOver(reply: number | undefined, cut?: TandemReplyOver["cut"]) {
    if (reply === this.reply) this.reply = undefined;
    this.onReplyOver(reply, cut);
  }

  private fail(why: TandemVoiceFailure) {
    const { turn } = this;
    this.turn = null;
    if (turn !== null) this.onFailure(turn, why);
  }

  private send(update: TandemVoiceUpdate) {
    if (this.window === undefined) return;
    if (this.waiting !== undefined) this.waiting.push(update);
    else this.window.webContents.send(TANDEM_VOICE_CHANNEL, update);
  }
}
