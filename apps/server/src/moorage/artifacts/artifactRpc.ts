import {
  type MoorageArtifactAddFileInput,
  type MoorageArtifactAddNoteInput,
  type MoorageArtifactAddNotePictureInput,
  type MoorageArtifactInput,
  type MoorageArtifactNumbersInput,
  type MoorageArtifactsListInput,
  MoorageArtifactsUnavailableError,
  type MoorageArtifactUpdateInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Artifacts from "./Artifacts.ts";
import * as ArtifactStore from "./ArtifactStore.ts";

const notOpen = new MoorageArtifactsUnavailableError({ operation: "open" });

/** The handlers of `moorage.artifacts.*`. They answer also while the storage did not open. */
export const makeArtifactRpcHandlers = Effect.gen(function* () {
  const artifacts = yield* Effect.serviceOption(Artifacts.Artifacts);
  const store = yield* Effect.serviceOption(ArtifactStore.ArtifactStore);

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
  const counted = Effect.map((count: number) => ({ count }));

  return {
    [WS_METHODS.moorageArtifactsList]: (input: MoorageArtifactsListInput) =>
      withStore((service) => service.list(input)),
    [WS_METHODS.moorageArtifactsGet]: ({ number }: MoorageArtifactInput) =>
      withStore((service) => service.get(number)),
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
      withStore((service) => service.remove(numbers).pipe(counted)),
    [WS_METHODS.moorageArtifactsBringBack]: ({ numbers }: MoorageArtifactNumbersInput) =>
      withStore((service) => service.bringBack(numbers).pipe(counted)),
    [WS_METHODS.moorageArtifactsEmptyBin]: () =>
      withStore((service) => service.emptyBin.pipe(counted)),
  };
});
