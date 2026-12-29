import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Socket from "effect/socket/Socket";

type Chunk = string | Uint8Array | Socket.CloseEvent;

// A receiver reads a frame only once all of it arrived, so a small message must not wait behind a
// large one that joined its frame.
const LARGE_MESSAGE_CHARS = 16 * 1024;

const isJsonObject = (chunk: Chunk): chunk is string =>
  typeof chunk === "string" && chunk.startsWith("{");

/** RPC peers of every version read a JSON array as the messages in it. */
export function combineJsonMessages(chunks: ReadonlyArray<Chunk>): Array<Chunk> {
  const frames: Array<Chunk> = [];
  let messages: Array<string> = [];
  const close = () => {
    if (messages.length > 0) {
      frames.push(messages.length === 1 ? messages[0]! : `[${messages.join(",")}]`);
    }
    messages = [];
  };
  for (const chunk of chunks) {
    if (!isJsonObject(chunk)) {
      close();
      frames.push(chunk);
      continue;
    }
    if (chunk.length >= LARGE_MESSAGE_CHARS) close();
    messages.push(chunk);
  }
  close();
  return frames;
}

/**
 * Sends the messages written while `gather` runs as one frame. Each frame costs a packet, its
 * headers and a radio slot however little it carries.
 */
export function batchSocketWrites(
  socket: Socket.Socket,
  gather: Effect.Effect<void> = Effect.yieldNow,
): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const writer = yield* socket.writer;
      const ready = Latch.makeUnsafe();
      let pending: Array<Chunk> = [];
      let failure: Socket.SocketError | undefined;
      const flush = Effect.suspend(() => {
        const frames = combineJsonMessages(pending);
        pending = [];
        ready.closeUnsafe();
        return Effect.forEach(frames, (frame) => writer.write(frame), { discard: true });
      });
      yield* ready.await.pipe(
        Effect.andThen(gather),
        Effect.andThen(flush),
        Effect.catch((error) =>
          Effect.sync(() => {
            failure = error;
          }),
        ),
        Effect.forever,
        Effect.forkScoped,
      );
      const enqueue = (chunks: ReadonlyArray<Chunk>) =>
        Effect.suspend(() => {
          if (failure) return Effect.fail(failure);
          pending.push(...chunks);
          ready.openUnsafe();
          return Effect.void;
        });
      return {
        write: (chunk) => enqueue([chunk]),
        writeAll: (chunks: Arr.NonEmptyReadonlyArray<string | Uint8Array>) => enqueue(chunks),
      };
    }),
  });
}
