import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";

export class BotMemoryError extends Schema.TaggedError<BotMemoryError>()("BotMemoryError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The bot's notes could not be read or saved.";
  }
}

/** Notes a section's bot keeps across its threads, one file per section. */
export class BotMemoryService extends Context.Service<
  BotMemoryService,
  {
    readonly read: (botId: string) => Effect.Effect<string, BotMemoryError>;
    /** Replaces the notes; empty notes delete them. */
    readonly save: (botId: string, notes: string) => Effect.Effect<void, BotMemoryError>;
  }
>()("t3/orchestration-v2/BotMemory/BotMemoryService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const dir = path.join(stateDir, "bot-memory");
  const writes = yield* Semaphore.make(1);
  // Encoding keeps a section id from naming a path outside the notes folder.
  const fileFor = (botId: string) => path.join(dir, `${encodeURIComponent(botId)}.md`);

  const read = Effect.fn("BotMemory.read")(
    function* (botId: string) {
      const file = fileFor(botId);
      if (!(yield* fs.exists(file))) return "";
      return yield* fs.readFileString(file);
    },
    Effect.mapError((cause) => new BotMemoryError({ cause })),
  );

  const save = Effect.fn("BotMemory.save")(
    function* (botId: string, notes: string) {
      const file = fileFor(botId);
      if (notes.trim() === "") {
        yield* fs.remove(file, { force: true });
        return;
      }
      yield* fs.makeDirectory(dir, { recursive: true });
      const staging = `${file}.staging`;
      yield* fs.remove(staging, { force: true }).pipe(
        Effect.andThen(fs.writeFileString(staging, notes, { flag: "wx" })),
        Effect.andThen(fs.rename(staging, file)),
        Effect.tapError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)),
      );
    },
    (effect) => writes.withPermits(1)(effect),
    Effect.mapError((cause) => new BotMemoryError({ cause })),
  );

  return { read, save };
});

export const layer = Layer.effect(BotMemoryService, make);
