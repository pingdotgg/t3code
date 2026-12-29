/**
 * Plays Tandem's Kokoro audio on Windows, where the desktop helper has no speaker. One PowerShell
 * process per reply reads WAV paths from stdin and plays them back to back with the built-in
 * `System.Media.SoundPlayer`; it starts while the first sentence is synthesized, so its start-up
 * overlaps that wait. A new reply ends the old process, cutting it off.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export const WINDOWS_PLAYER_SCRIPT = [
  "$player = New-Object System.Media.SoundPlayer",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {",
  "  $player.SoundLocation = $line",
  "  $player.PlaySync()",
  "  Remove-Item -LiteralPath $line -ErrorAction SilentlyContinue",
  "}",
].join("\n");

/** 16-bit mono PCM as a WAV file. */
export function wavBytes(pcm: Int16Array, rate: number): Uint8Array {
  const data = pcm.byteLength;
  const wav = new Uint8Array(44 + data);
  const view = new DataView(wav.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) wav[at + i] = value.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + data, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, data, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i]!, true);
  return wav;
}

interface Playing {
  readonly scope: Scope.Closeable;
  readonly write: (line: string) => Effect.Effect<void>;
}

export const makeWindowsVoicePlayer = Effect.fn("WindowsVoicePlayer.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layerScope = yield* Effect.scope;
  const playing = yield* Ref.make<Playing | undefined>(undefined);
  let piece = 0;
  // Removed with the server; the player deletes each file once it has played it.
  const folder = yield* Effect.cached(
    fs.makeTempDirectoryScoped({ prefix: "t3-tandem-voice-" }).pipe(Scope.provide(layerScope)),
  );

  const stop = Ref.getAndSet(playing, undefined).pipe(
    Effect.flatMap((old) => (old === undefined ? Effect.void : Scope.close(old.scope, Exit.void))),
  );

  const start = Effect.gen(function* () {
    yield* stop;
    const scope = yield* Scope.fork(layerScope);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PLAYER_SCRIPT],
          {
            stdin: { stream: "pipe", endOnDone: false },
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: Duration.seconds(1),
          },
        ),
      )
      .pipe(Scope.provide(scope));
    const started: Playing = {
      scope,
      write: (line) =>
        Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), handle.stdin).pipe(Effect.ignore),
    };
    yield* Ref.set(playing, started);
    return started;
  });

  /** Queues one piece; `first` cuts off the reply before and starts a new player. */
  const play = Effect.fn("WindowsVoicePlayer.play")(function* (
    pcm: Int16Array,
    rate: number,
    first: boolean,
  ) {
    const player = first ? yield* start : ((yield* Ref.get(playing)) ?? (yield* start));
    const file = path.join(yield* folder, `piece-${piece++}.wav`);
    yield* fs.writeFile(file, wavBytes(pcm, rate));
    yield* player.write(file);
  });

  return { play, stop };
});
