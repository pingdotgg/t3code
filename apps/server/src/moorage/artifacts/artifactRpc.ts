import {
  type MoorageArtifactAddCommentInput,
  type MoorageArtifactAddFileInput,
  type MoorageArtifactAddNoteInput,
  type MoorageArtifactAddNotePictureInput,
  type MoorageArtifactInput,
  type MoorageArtifactNumbersInput,
  type MoorageArtifactBringBackInput,
  type MoorageArtifactResolveCommentInput,
  type MoorageArtifactShareInput,
  type MoorageArtifactsListInput,
  MoorageArtifactsUnavailableError,
  type MoorageArtifactUpdateInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ArtifactComments from "./ArtifactComments.ts";
import * as Artifacts from "./Artifacts.ts";
import * as ArtifactShares from "./ArtifactShares.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const notOpen = new MoorageArtifactsUnavailableError({ operation: "open" });

/** The handlers of `moorage.artifacts.*`. They answer also while the storage did not open. */
export const makeArtifactRpcHandlers = Effect.gen(function* () {
  const artifacts = yield* Effect.serviceOption(Artifacts.Artifacts);
  const store = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);
  const comments = yield* Effect.serviceOption(ArtifactComments.ArtifactComments);
  const shares = yield* Effect.serviceOption(ArtifactShares.ArtifactShares);

  const withArtifacts = <A, E, R>(
    use: (service: Artifacts.Artifacts["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(artifacts, {
      onNone: (): Effect.Effect<A, E | MoorageArtifactsUnavailableError, R> => Effect.fail(notOpen),
      onSome: use,
    });
  const withStore = <A, E, R>(
    use: (service: ArtifactStore.ArtifactStore["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(store, {
      onNone: (): Effect.Effect<A, E | MoorageArtifactsUnavailableError, R> => Effect.fail(notOpen),
      onSome: use,
    });
  const withComments = <A, E, R>(
    use: (service: ArtifactComments.ArtifactComments["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(comments, {
      onNone: (): Effect.Effect<A, E | MoorageArtifactsUnavailableError, R> => Effect.fail(notOpen),
      onSome: use,
    });
  const withShares = <A, E, R>(
    use: (service: ArtifactShares.ArtifactShares["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    Option.match(shares, {
      onNone: (): Effect.Effect<A, E | MoorageArtifactsUnavailableError, R> => Effect.fail(notOpen),
      onSome: use,
    });
  const counted = Effect.map((count: number) => ({ count }));

  /** The record, with its versions, comments and share beside it. */
  const getWhole = (number: number) =>
    withStore((service) =>
      Effect.gen(function* () {
        const artifact = yield* service.get(number);
        const besides = yield* Effect.all({
          versions: service.versionsOf(number),
          comments: withComments((kept) => kept.of(number)),
          share: withShares((kept) => kept.of(number)),
        }).pipe(
          Effect.mapError(
            (cause) => new MoorageArtifactsUnavailableError({ operation: "read", cause }),
          ),
        );
        const versions =
          besides.versions.length > 0
            ? besides.versions
            : [
                {
                  number,
                  version: 1,
                  madeAt: artifact.madeAt,
                  removedAt: artifact.removedAt,
                },
              ];
        return { ...artifact, ...besides, versions };
      }),
    );

  return {
    [WS_METHODS.moorageArtifactsList]: (input: MoorageArtifactsListInput) =>
      withStore((service) => service.list(input)),
    [WS_METHODS.moorageArtifactsGet]: ({ number }: MoorageArtifactInput) => getWhole(number),
    [WS_METHODS.moorageArtifactsSubscribe]: () =>
      Stream.unwrap(withStore((service) => Effect.succeed(service.changes))),
    [WS_METHODS.moorageArtifactsAddFile]: (input: MoorageArtifactAddFileInput) =>
      withArtifacts((service) => service.addFile(input)),
    [WS_METHODS.moorageArtifactsAddNote]: (input: MoorageArtifactAddNoteInput) =>
      withArtifacts((service) => service.addNote(input)),
    [WS_METHODS.moorageArtifactsAddNotePicture]: (input: MoorageArtifactAddNotePictureInput) =>
      withArtifacts((service) => service.addNotePicture(input)),
    [WS_METHODS.moorageArtifactsUpdate]: (input: MoorageArtifactUpdateInput) =>
      withArtifacts((service) => service.update(input)),
    [WS_METHODS.moorageArtifactsRemove]: ({ numbers }: MoorageArtifactNumbersInput) =>
      withStore((service) =>
        service.remove(numbers).pipe(
          Effect.map(({ count, removedAt }) => ({
            count,
            removedAt:
              removedAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(removedAt)),
          })),
        ),
      ),
    [WS_METHODS.moorageArtifactsBringBack]: ({
      numbers,
      removedAt,
    }: MoorageArtifactBringBackInput) =>
      withStore((service) =>
        service
          .bringBack(numbers, removedAt === undefined ? undefined : Date.parse(removedAt))
          .pipe(counted),
      ),
    [WS_METHODS.moorageArtifactsEmptyBin]: () =>
      withStore((service) => service.emptyBin.pipe(counted)),
    [WS_METHODS.moorageArtifactsAddComment]: ({
      number,
      text,
      spot,
      spotWidth,
    }: MoorageArtifactAddCommentInput) =>
      withComments((service) =>
        service.add({
          number,
          text,
          spot: spot ?? null,
          spotWidth: spotWidth ?? null,
          madeBy: { type: "person" },
          threadId: null,
        }),
      ),
    [WS_METHODS.moorageArtifactsResolveComment]: ({
      id,
      resolved,
    }: MoorageArtifactResolveCommentInput) =>
      withComments((service) => service.resolve({ id, resolved, threadId: null })),
    [WS_METHODS.moorageArtifactsShare]: ({ number, until }: MoorageArtifactShareInput) =>
      // An end that is no date has passed, and is refused as one.
      withShares((service) => service.share(number, Date.parse(until) || 0)),
    [WS_METHODS.moorageArtifactsStopSharing]: ({ number }: MoorageArtifactInput) =>
      withShares((service) => service.stop(number).pipe(counted)),
  };
});
