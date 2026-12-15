import {
  type MoorageArtifact,
  MoorageArtifactNotFoundError,
  MoorageArtifactRejectedError,
  type MoorageArtifactsListInput,
  type MoorageArtifactsListResult,
  MoorageArtifactsUnavailableError,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ArtifactOrigin from "./ArtifactOrigin.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

type Facts = MoorageArtifact["facts"];
type ReadError =
  | MoorageArtifactNotFoundError
  | MoorageArtifactRejectedError
  | MoorageArtifactsUnavailableError;

export interface SnapPicture {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** What agents do with Snaps, through T3 Code's MCP tools. */
export class Snaps extends Context.Service<
  Snaps,
  {
    readonly list: (
      input: Pick<MoorageArtifactsListInput, "fixed" | "words" | "before" | "limit">,
    ) => Effect.Effect<MoorageArtifactsListResult, MoorageArtifactsUnavailableError>;
    /** The picture is null when it is gone or too large to hand to a model. */
    readonly read: (
      number: number,
    ) => Effect.Effect<
      { readonly snap: MoorageArtifact; readonly picture: SnapPicture | null },
      ReadError
    >;
    /** Keeps a PNG an agent took in its thread as a Snap. */
    readonly keep: (input: {
      readonly png: Uint8Array;
      readonly words: string;
      readonly facts: Facts;
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
    }) => Effect.Effect<MoorageArtifact, MoorageArtifactsUnavailableError>;
    /** Marks a Snap fixed, saying what fixed it, or opens it again with null. */
    readonly markFixed: (
      number: number,
      fixed: { readonly what: string } | null,
    ) => Effect.Effect<MoorageArtifact, ReadError>;
  }
>()("t3/moorage/artifacts/Snaps") {}

const failed = (operation: "read" | "write") => (cause: unknown) =>
  new MoorageArtifactsUnavailableError({ operation, cause });

const titleOf = (words: string) => words.trim().slice(0, 255).trim() || "A Snap without words";

const make = Effect.gen(function* () {
  const store = yield* ArtifactStore.ArtifactStore;
  const origin = yield* ArtifactOrigin.ArtifactOrigin;
  const fileSystem = yield* FileSystem.FileSystem;

  const snapOf = Effect.fnUntraced(function* (number: number) {
    const snap = yield* store.get(number);
    if (snap.kind !== "snap") {
      return yield* new MoorageArtifactRejectedError({ reason: "not-a-snap" });
    }
    return snap;
  });

  return Snaps.of({
    list: Effect.fn("Snaps.list")((input) => store.list({ ...input, kind: "snap" })),
    read: Effect.fn("Snaps.read")(function* (number) {
      const snap = yield* snapOf(number);
      const file = yield* store.fileOf(number).pipe(Effect.mapError(failed("read")));
      if (
        file === null ||
        !file.mimeType.startsWith("image/") ||
        file.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      ) {
        return { snap, picture: null };
      }
      const bytes = yield* fileSystem.readFile(file.path).pipe(
        Effect.map((data): Uint8Array | null => data),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.mapError(failed("read")),
      );
      return { snap, picture: bytes === null ? null : { mimeType: file.mimeType, bytes } };
    }),
    keep: Effect.fn("Snaps.keep")(
      function* ({ png, words, facts, threadId, providerInstanceId }) {
        const path = yield* fileSystem.makeTempFileScoped({ prefix: "snap-", suffix: ".png" });
        yield* fileSystem.writeFile(path, png);
        const staged = yield* store.stage(path);
        const thread = yield* origin.thread(threadId);
        const at = yield* Clock.currentTimeMillis;
        const number = yield* store.keep({
          // Taken once, so nothing else can report the same source.
          sourceKey: `snap:${staged.sha256}:${at}`,
          file: { name: `snap-${at}.png`, mimeType: "image/png", staged },
          draft: {
            kind: "snap",
            title: titleOf(words),
            words: words.trim(),
            facts,
            madeBy: { type: "agent", providerInstanceId },
            madeAt: at,
            thread: {
              id: threadId,
              title: thread?.title ?? null,
              exists: thread?.exists ?? true,
            },
            runId: yield* origin.activeRun(threadId).pipe(Effect.orElseSucceed(() => null)),
            messageId: null,
            attachmentId: null,
            projectId: thread?.projectId ?? null,
            repositoryKey: thread === null ? null : yield* origin.repositoryKey(thread.projectId),
          },
        });
        return yield* store.get(number);
      },
      Effect.scoped,
      Effect.mapError(failed("write")),
    ),
    markFixed: Effect.fn("Snaps.markFixed")(function* (number, fixed) {
      const snap = yield* snapOf(number);
      yield* store.update(number, snap.revision, { fixed }).pipe(
        // Changed meanwhile, as by a person on the Artifacts page: this decides the state alone.
        Effect.catchTags({
          MoorageArtifactChangedError: ({ revision }) => store.update(number, revision, { fixed }),
        }),
        Effect.catchTags({
          MoorageArtifactChangedError: (cause) => Effect.fail(failed("write")(cause)),
        }),
      );
      return yield* store.get(number);
    }),
  });
});

export const layer = Layer.effect(Snaps, make);
