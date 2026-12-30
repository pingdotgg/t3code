// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-console, t3code/no-global-process-runtime -- A standalone Electron script.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type * as NodeNet from "node:net";

import type { TandemCallClientFrame } from "@t3tools/contracts/tandemCall";
import type { TandemSurfaceEvent } from "@t3tools/contracts/tandemSurface";
import * as Electron from "electron";
import { WebSocketServer, type WebSocket } from "ws";

import { TANDEM_VOICE_CHANNEL } from "../src/ipc/channels.ts";
import { TandemWindows } from "../src/tandem/TandemWindows.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail === "" ? "" : JSON.stringify(detail)}`);
};
const until = async (name: string, test: () => boolean) => {
  for (let tries = 0; tries < 200 && !test(); tries += 1) await sleep(50);
  check(name, test());
};

/** Stands in for TruSphere and the cluster. */
interface Relayed {
  readonly socket: WebSocket;
  readonly authorization: string | undefined;
  readonly frames: Array<TandemCallClientFrame>;
  bytes: number;
  loudest: number;
}

const HELLO: TandemCallClientFrame = {
  type: "hello",
  protocol: 1,
  rules: "",
  listening: "off",
  bubbles: [],
};

async function main() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  const calls: Relayed[] = [];
  server.on("connection", (socket, request) => {
    const call: Relayed = {
      socket,
      authorization: request.headers.authorization,
      frames: [],
      bytes: 0,
      loudest: 0,
    };
    calls.push(call);
    socket.on("message", (data: Buffer, isBinary) => {
      if (!isBinary) {
        const frame = JSON.parse(data.toString()) as TandemCallClientFrame;
        call.frames.push(frame);
        if (frame.type === "hello") {
          socket.send(
            JSON.stringify({ type: "ready", protocol: 1, model: "none", speechModel: "none" }),
          );
        }
        return;
      }
      call.bytes += data.length;
      for (let at = 0; at + 1 < data.length; at += 2) {
        call.loudest = Math.max(call.loudest, Math.abs(data.readInt16LE(at)));
      }
    });
  });
  const endpoint = `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;

  const made: Electron.BrowserWindow[] = [];
  const events: TandemSurfaceEvent[] = [];
  const tandem = new TandemWindows(
    process.platform,
    (options) => {
      const window = new Electron.BrowserWindow(options);
      made.push(window);
      return window;
    },
    {
      view: NodePath.join(__dirname, "tandem-preload.cjs"),
      voice: NodePath.join(__dirname, "tandem-voice-preload.cjs"),
    },
    (event) => {
      events.push(event);
      // The Hub's server has nothing left to decide, so the call may take over.
      if (event.event === "call" && event.state === "idle") {
        tandem.handle({ op: "call", line: { callId: event.callId!, hello: HELLO } });
      }
    },
  );
  const connect = async (callId: string) => {
    const before = calls.length;
    tandem.handle({
      op: "call",
      line: { connect: { callId, endpoint, token: `token-${callId}` } },
    });
    await until(`call ${callId} connects`, () => calls.length > before);
    return calls.at(-1)!;
  };
  const state = () =>
    events.findLast((event) => event.event === "listening" && "state" in event) as
      | Extract<TandemSurfaceEvent, { readonly event: "listening" }>
      | undefined;
  const micFrames = (call: Relayed) =>
    call.frames.flatMap((frame) => (frame.type === "mic" ? [frame.state] : []));
  const quiet = async (name: string, call: Relayed) => {
    // What was on its way when it closed.
    await sleep(300);
    const before = call.bytes;
    await sleep(700);
    check(name, call.bytes === before, call.bytes - before);
  };
  const voicePage = () =>
    made.findLast((one) => !one.isDestroyed() && one.webContents.getURL().startsWith("https:"));

  const shoot = async (name: string) => {
    for (const window of made) {
      if (window.isDestroyed() || !window.isVisible()) continue;
      const image = await window.webContents.capturePage();
      await NodeFSP.writeFile(
        NodePath.join(process.env.TANDEM_SMOKE_SHOTS!, `voice-${name}-${window.id}.png`),
        image.toPNG(),
      );
    }
  };

  tandem.handle({ op: "voice", session: true });
  await until("the voice page loads", () => voicePage()?.webContents.isLoading() === false);
  check(
    "the page reaches no network",
    (await voicePage()!.webContents.executeJavaScript(
      "fetch('/x').then(() => 'open', () => 'shut')",
    )) === "shut",
  );
  check("the microphone starts off", state()?.state === "off");

  tandem.handle({ op: "listening", on: true, sleeping: false });
  check(
    "turning it on asks for a call",
    events.some((e) => e.event === "call" && e.state === "wanted"),
  );
  await sleep(1000);
  await shoot("connecting");
  const first = await connect("a");
  await until("the call hears the microphone", () => first.bytes > 32_000 && first.loudest > 1000);
  check("with what was said before it joined", first.frames[0]?.type === "hello", first.frames[0]);
  check("the token is only in the header", first.authorization === "Bearer token-a");
  const since = first.bytes;
  await sleep(2000);
  const rate = (first.bytes - since) / 2 / 32;
  check("audio arrives as fast as it is said", rate > 850 && rate < 1150, rate);

  await shoot("on-call");

  // A reply plays while the microphone is open.
  const pcm = new Int16Array(24_000).map((_, at) => Math.sin(at / 9) * 8000);
  const piece = new Uint8Array(pcm.buffer);
  const isOver = (turn: number) =>
    events.some((event) => event.event === "reply-over" && event.turn === turn);
  check(
    "a reply plays",
    tandem.handle({ op: "play", pcm: piece, rate: 24_000, first: true, turn: 1 }).ok,
  );
  tandem.handle({ op: "reply-end", turn: 1, cut: false });
  await until("and says when it is over", () => isOver(1));
  tandem.handle({ op: "play", pcm: piece, rate: 24_000, first: true, turn: 2 });
  tandem.handle({ op: "reply-end", turn: 2, cut: true });
  await until("also when the server cuts it off", () => isOver(2));

  tandem.handle({ op: "call", line: { microphone: "sleeping" } });
  const asleep = first.bytes;
  await sleep(500);
  check("asleep, the call still hears", first.bytes > asleep && state()?.state === "sleeping");
  await shoot("asleep");
  first.socket.send(JSON.stringify({ type: "wake" }));
  await until("the call can wake it", () =>
    events.some((event) => event.event === "call" && event.frame !== undefined),
  );
  tandem.handle({ op: "listening", on: true, sleeping: false });

  tandem.handle({ op: "call", line: { microphone: "off" } });
  await quiet("off, nothing is sent", first);
  check("the call knows the microphone closed", micFrames(first).at(-1) === "closed");

  // Push-to-talk on the open connection.
  tandem.handle({ op: "control-key", action: "pressed" });
  await sleep(1000);
  check("a press sends nothing yet", micFrames(first).at(-1) === "closed");
  const held = first.bytes;
  tandem.handle({ op: "control-key", action: "hold" });
  await until("a hold sends it from the press on", () => first.bytes - held > 20_000);
  tandem.handle({ op: "control-key", action: "hold-ended" });
  await quiet("letting go sends nothing more", first);
  first.socket.send(
    JSON.stringify({
      type: "transcript",
      rev: 1,
      keep: 0,
      settled: ["Open", "Mail"],
      tail: [],
      audioMs: 1000,
      final: true,
    }),
  );
  await until("the last words turn it off", () => state()?.state === "off");
  check(
    "and reach the server",
    events.some((event) => event.event === "utterance" && event.text === "Open Mail"),
  );

  tandem.handle({ op: "listening", on: true, sleeping: false });
  first.socket.terminate();
  await until("a dropped call is reported", () =>
    events.some((event) => event.event === "call" && event.state === "ended"),
  );
  check("the microphone stays on for the next", state()?.state === "listening");
  const second = await connect("b");
  await until("which hears it", () => second.bytes > 0);

  tandem.handle({ op: "play", pcm: piece, rate: 24_000, first: true, turn: 3 });
  voicePage()!.webContents.forcefullyCrashRenderer();
  await until("a reply that was playing is over", () => isOver(3));
  await until("a crashed page turns it off", () => state()?.state === "off");
  await quiet("and sends nothing", second);
  tandem.handle({ op: "listening", on: true, sleeping: false });
  const again = second.bytes;
  await until("it can be turned on again", () => second.bytes > again);

  const contents = voicePage()!.webContents;
  Electron.ipcMain.emit(
    TANDEM_VOICE_CHANNEL,
    { sender: contents, senderFrame: contents.mainFrame },
    { type: "failed", turn: 1, why: "failed" },
  );
  check("an earlier capture's failure leaves it on", state()?.state === "listening");

  second.socket.close(4503);
  await until("with nobody to hear, it goes off", () => state()?.state === "off");
  tandem.handle({ op: "listening", on: true, sleeping: false });
  tandem.handle({ op: "call", line: { refused: "not-enabled" } });
  check("a refusal turns it off", state()?.state === "off");
  await sleep(500);
  await shoot("refused");

  tandem.handle({ op: "listening", on: true, sleeping: false });
  const stuck = await connect("stuck");
  await until("the call hears", () => stuck.bytes > 0);
  tandem.handle({ op: "helper-gone" });
  check("the helper's end turns it off", state()?.state === "off");
  await quiet("and nothing more is sent", stuck);
  await shoot("helper-gone");

  tandem.handle({ op: "listening", on: true, sleeping: false });
  const third = await connect("c");
  await until("the call hears", () => third.bytes > 0);
  let closed = false;
  third.socket.once("close", () => (closed = true));
  tandem.reset();
  await until("the server going away ends the call", () => closed);
  check(
    "and nothing is left",
    made.every((window) => window.isDestroyed()),
  );
  server.close();
}

// Tandem's windows are the only ones here, and the last check comes after they close.
Electron.app.on("window-all-closed", () => {});
void Electron.app.whenReady().then(async () => {
  Electron.app.dock?.hide();
  try {
    await main();
  } catch (cause) {
    failed += 1;
    console.error(cause);
  }
  console.log(failed === 0 ? "All passed" : `${failed} failed`);
  Electron.app.exit(failed === 0 ? 0 : 1);
});
