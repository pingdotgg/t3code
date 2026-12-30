// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-timers-in-effect, effecttsgo/global-console, effecttsgo/global-console-in-effect, effecttsgo/global-json-in-effect, t3code/no-global-process-runtime -- A standalone script.
/**
 * Plays recordings to Tandem's own hearing at the speed they were spoken, through the parts the desktop
 * app and this server use, and says how fast and how well it hears and what that costs this machine.
 *
 *     node scripts/measure-tandem-hearing.ts <parakeet.gguf> <silero.gguf> <speech.wav> <reply.wav> <reply.txt>
 *
 * The recordings are 16 kHz mono PCM16. `reply` is Tandem's own voice, which it must not answer.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import type { OpenTandemCallSocket } from "@t3tools/client-runtime/tandem-call-connection";
import { TandemMicrophone } from "@t3tools/client-runtime/tandem-microphone";
import {
  TandemSurfaceEvent,
  TandemSurfaceRequest,
  type TandemSurfaceReply,
} from "@t3tools/contracts/tandemSurface";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as TandemLocalHearing from "../../server/src/desktopControl/TandemLocalHearing.ts";
import * as TandemRelevance from "../../server/src/desktopControl/TandemRelevance.ts";
import * as TandemSurface from "../../server/src/desktopControl/TandemSurface.ts";
import { split, wordKey } from "../../server/src/desktopControl/TandemTranscript.ts";
import { loadNativeSpeechModel } from "../../server/src/speech/native.ts";

const [modelPath, vadPath, speechPath, replyPath, replyTextPath] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];
const PIECE_MS = 40;
const BYTES_PER_MS = 32;

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};
const percentile = (all: ReadonlyArray<number>, share: number) =>
  Math.round(all.toSorted((a, b) => a - b)[Math.floor(all.length * share)] ?? NaN);

const readWav = (path: string) => {
  const file = NodeFS.readFileSync(path);
  let at = 12;
  while (file.toString("latin1", at, at + 4) !== "data") at += 8 + file.readUInt32LE(at + 4);
  return file.subarray(at + 8, at + 8 + file.readUInt32LE(at + 4));
};
const silence = (ms: number) => Buffer.alloc(ms * BYTES_PER_MS);

/** Processor time and memory of the model's process, the only one this script starts. */
const usage = () => {
  const run = (command: string, args: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync(command, args, { encoding: "utf8" }).stdout;
  if (process.platform === "win32") {
    const said = run("powershell", [
      "-NoProfile",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='node.exe'" | ForEach-Object { "$(($_.KernelModeTime + $_.UserModeTime) / 10000) $($_.WorkingSetSize) $($_.PrivatePageCount * 1)" }`,
    ]);
    const [cpuMs = 0, bytes = 0] = said.trim().split(/\s+/).map(Number);
    return { cpuMs, megabytes: Math.round(bytes / 1e6) };
  }
  const row = run("ps", ["-axo", "ppid=,time=,rss=,comm="])
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([parent, , , command]) => parent === `${process.pid}` && /node/.test(command ?? ""));
  const [minutes = 0, seconds = 0] = (row?.[1] ?? "0:0").split(":").map(Number);
  return {
    cpuMs: (minutes * 60 + seconds) * 1000,
    megabytes: Math.round(Number(row?.[2] ?? 0) / 1e3),
  };
};

interface Word {
  readonly text: string;
  readonly t0Ms: number;
  readonly t1Ms: number;
}
/** The whole recording at once, which knows when each word ended. */
const reference = async (pcm: Buffer): Promise<ReadonlyArray<Word>> => {
  const { TranscribeModel } = await import(
    new URL("../../server/node_modules/transcribe-cpp/dist/index.js", import.meta.url).href
  );
  const model = await TranscribeModel.load(modelPath, { backend: "cpu" });
  const session = model.createSession({ nThreads: 4 });
  const samples = Float32Array.from(
    new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length)),
    (sample) => sample / 32_768,
  );
  const { words } = await session.run(samples, { timestamps: "word" });
  session.dispose();
  model.dispose();
  // The silence after a word can count as part of it.
  return words.map(({ text, t0Ms, t1Ms }: Word) => ({
    text,
    t0Ms,
    t1Ms: Math.min(t1Ms, t0Ms + 700),
  }));
};

/** How many words have to change to make one of the other. */
const wordErrors = (heard: ReadonlyArray<string>, said: ReadonlyArray<string>) => {
  let row = said.map((_, at) => at + 1);
  heard.forEach((word, index) => {
    let corner = index;
    let left = index + 1;
    row = row.map((above, at) => {
      left = Math.min(above + 1, left + 1, corner + (word === said[at] ? 0 : 1));
      corner = above;
      return left;
    });
  });
  return row.at(-1) ?? heard.length;
};
const keys = (text: string) => split(text).map(wordKey);

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(TandemSurfaceEvent));
const decodeRequest = Schema.decodeSync(Schema.fromJsonString(TandemSurfaceRequest));

/** The app's microphone on this server's hearing, over the same lines of text as between the two. */
const connect = Effect.fnUntraced(function* (openSocket: OpenTandemCallSocket) {
  const lines = yield* Queue.unbounded<string>();
  const utterances = new Map<string, { text: string; final: boolean; at: number }>();
  const said: Array<{ readonly words: number; readonly at: number }> = [];
  let turn = 0;
  let loadedAt = 0;
  const count = () =>
    [...utterances.values()].reduce((sum, { text }) => sum + split(text).length, 0);
  const calls: string[] = [];
  const microphone = new TandemMicrophone({
    capture: (next) => (turn = next ?? 0),
    openSocket,
    emit: (event) => {
      if (event.event === "transcript" || event.event === "utterance") {
        utterances.set(event.id, {
          text: event.text,
          final: event.event === "utterance",
          at: performance.now(),
        });
        said.push({ words: count(), at: performance.now() });
      }
      if (event.event === "call") calls.push(event.state ?? "frame");
      Queue.offerUnsafe(lines, encodeEvent(event));
    },
    chime: () => {},
    hush: () => {},
    problem: (what) => check("somebody hears", false, JSON.stringify(what)),
    changed: () => {},
  });
  const surface = yield* TandemSurface.fromLines(Stream.fromQueue(lines), (line) =>
    Effect.sync(() => {
      const { id, request } = decodeRequest(line);
      if (request.op === "local-hearing") microphone.localHearing(request.ready);
      if (request.op === "local-words") {
        microphone.localWords(request.stream, request.text, request.done, request.audioMs);
      }
      const reply: TandemSurfaceReply = { id, ok: true };
      Queue.offerUnsafe(lines, JSON.stringify(reply));
    }),
  );
  yield* TandemLocalHearing.hear(surface, {
    ready: Effect.succeed(true),
    open: Effect.gen(function* () {
      const over = yield* Effect.abortSignal;
      const startedAt = performance.now();
      const model = yield* Effect.promise(() =>
        loadNativeSpeechModel(modelPath, over, undefined, "cpu", vadPath),
      );
      loadedAt = performance.now() - startedAt;
      return { model, vadPath };
    }),
  });
  yield* Effect.sleep(100);
  microphone.toggle();
  yield* Effect.sleep(100);
  return {
    microphone,
    calls,
    said,
    utterances,
    loadMs: () => Math.round(loadedAt),
    text: () => [...utterances.values()].map(({ text }) => text).join(" "),
    /** Speaks the recording; `at` runs when that much of it was said. */
    speak: Effect.fnUntraced(function* (pcm: Buffer, at?: { ms: number; run: () => void }) {
      const startedAt = performance.now();
      let ran = at === undefined;
      for (let ms = 0; ms * BYTES_PER_MS < pcm.length; ms += PIECE_MS) {
        const wait = startedAt + ms + PIECE_MS - performance.now();
        if (wait > 0) yield* Effect.sleep(wait);
        const from = ms * BYTES_PER_MS;
        microphone.hears(turn, pcm.subarray(from, from + PIECE_MS * BYTES_PER_MS));
        if (!ran && at !== undefined && ms >= at.ms) {
          ran = true;
          at.run();
        }
      }
      return startedAt;
    }),
  };
});

const noCall: OpenTandemCallSocket = () => {
  throw new Error("No call.");
};

const main = Effect.gen(function* () {
  const [cpu] = NodeOS.cpus();
  console.log(
    `${cpu?.model.trim()}, ${NodeOS.availableParallelism()} threads, ${Math.round(NodeOS.totalmem() / 1e9)} GB, ${process.platform} ${NodeOS.release()}`,
  );
  const speech = readWav(speechPath);
  const words = yield* Effect.promise(() => reference(speech));
  const truth = words.flatMap(({ text }) => keys(text));
  const speechMs = speech.length / BYTES_PER_MS;

  yield* Effect.gen(function* () {
    const app = yield* connect(noCall);
    const minutes = Buffer.concat([speech, speech, silence(3_000)]);
    // Loaded by the first sound, which has to wait for it.
    yield* app.speak(Buffer.concat([speech.subarray(0, 64_000), silence(4_000)]));
    const loadMs = app.loadMs();
    app.utterances.clear();
    app.said.length = 0;
    const before = usage();
    const startedAt = yield* app.speak(minutes);
    const after = usage();
    const spokenFor = minutes.length / BYTES_PER_MS;
    const twice = [...words, ...words.map((word) => ({ ...word, t1Ms: word.t1Ms + speechMs }))];
    const delays = twice.flatMap(({ t1Ms }, index) => {
      const shown = app.said.find(({ words: count }) => count > index);
      return shown === undefined ? [] : [shown.at - startedAt - t1Ms];
    });
    const errors = wordErrors(keys(app.text()), [...truth, ...truth]);
    console.log(`loading ${loadMs} ms, memory ${after.megabytes} MB`);
    console.log(
      `processor ${Math.round(((after.cpuMs - before.cpuMs) / spokenFor) * 100)}% of one core while speaking`,
    );
    console.log(
      `from the end of a word to its text: half within ${percentile(delays, 0.5)} ms, 95% within ${percentile(delays, 0.95)} ms`,
    );
    const lastWords = delays.slice(-10);
    check("it keeps up", percentile(lastWords, 0.5) < 4_000, `${percentile(lastWords, 0.5)} ms`);
    check(
      "words are as good as hearing it all at once",
      errors <= truth.length * 2 * 0.06,
      `${errors} of ${truth.length * 2} differ`,
    );
    const quietFrom = usage();
    yield* app.speak(silence(10_000));
    console.log(
      `processor ${Math.round((usage().cpuMs - quietFrom.cpuMs) / 100)}% of one core in silence`,
    );
    console.log(`heard: ${app.text().slice(0, 600)}`);
  }).pipe(Effect.scoped);

  // A stand-in for the cluster hears the middle of it, from a pause on, and drops in mid-sentence.
  yield* Effect.gen(function* () {
    let relay: Parameters<OpenTandemCallSocket>[1] | undefined;
    let heardFrom = 0;
    let sent = 0;
    let rev = 0;
    const app = yield* connect((_grant, on) => {
      relay = on;
      setTimeout(on.opened, 50);
      return {
        send: (data) => {
          if (typeof data === "string") {
            if (JSON.parse(data).type !== "hello") return;
            on.text(JSON.stringify({ type: "ready", protocol: 1, model: "", speechModel: "" }));
            return;
          }
          sent += data.length;
          // About what the cluster does: words 300 ms later, settled after a second.
          const audioMs = Math.round(sent / BYTES_PER_MS);
          if (audioMs % 200 >= PIECE_MS) return;
          const ended = (before: number) =>
            words.filter(
              ({ t0Ms, t1Ms }) => t0Ms > heardFrom && t1Ms <= heardFrom + audioMs - before,
            );
          const told = ended(300);
          const all = told.map(({ text }) => text.trim());
          const settled = ended(1_000).length;
          on.text(
            JSON.stringify({
              type: "transcript",
              rev: ++rev,
              keep: 0,
              settled: all.slice(0, settled),
              tail: all.slice(settled),
              audioMs: Math.max(0, audioMs - 300),
              starts: told.map(({ t0Ms }) => Math.round(t0Ms - heardFrom)),
              ends: told.map(({ t1Ms }) => Math.round(t1Ms - heardFrom)),
            }),
          );
        },
        ping: () => on.pong(),
        close: () => {},
      };
    });
    const startedAt = performance.now();
    const lines = setInterval(() => {
      if (relay === undefined || app.calls.at(-1) !== "idle") return;
      app.calls.push("answered");
      // The microphone gives it the last 600 ms it kept.
      heardFrom = performance.now() - startedAt - 600;
      app.microphone.line({
        callId: "a",
        hello: { type: "hello", protocol: 1, rules: "", listening: "listening", bubbles: [] },
      });
    }, 5);
    app.microphone.line({ connect: { callId: "a", endpoint: "wss://call.test", token: "t" } });
    const dropAt = words[Math.floor(words.length * 0.6)]!.t1Ms - 100;
    yield* app.speak(Buffer.concat([speech, silence(4_000)]), {
      ms: dropAt,
      run: () => relay?.closed(1006),
    });
    clearInterval(lines);
    const errors = wordErrors(keys(app.text()), truth);
    check("the call took over", app.calls.includes("live") && app.calls.includes("ended"));
    check(
      "no word is lost or said twice when the call comes and goes",
      errors <= 2,
      `${errors} of ${truth.length} differ: ${app.text()}`,
    );
  }).pipe(Effect.scoped);

  // Its own voice, as loud as the user's: what echo cancellation would have to miss all of.
  yield* Effect.gen(function* () {
    const app = yield* connect(noCall);
    const reply = NodeFS.readFileSync(replyTextPath, "utf8").trim();
    const told = TandemRelevance.tell(reply, { aloud: true, at: 0 });
    yield* app.speak(Buffer.concat([readWav(replyPath), silence(4_000)]));
    const heard = [...app.utterances.values()].map(({ text }) => split(text));
    check("its own voice was heard", heard.length > 0);
    for (const utterance of heard) {
      check(
        "its own voice is not answered",
        TandemRelevance.skips(told, {
          utterance,
          fresh: utterance,
          startedAt: 0,
          approvalWaits: false,
        }),
        utterance.join(" "),
      );
    }
  }).pipe(Effect.scoped);
});

await Effect.runPromise(main);
console.log(failed === 0 ? "All passed" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
