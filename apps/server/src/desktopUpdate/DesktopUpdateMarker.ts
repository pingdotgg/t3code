import { DESKTOP_UPDATE_IN_PROGRESS_TTL_MS } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UpdateMarker = Schema.fromJsonString(
  Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number }),
);
const encodeUpdateMarker = Schema.encodeEffect(UpdateMarker);

/**
 * Makes SSH launches wait for the server that replaces this one instead of starting their own.
 * The server writes it, so it also covers a boot service whose launcher predates its own lock.
 */
export const publish = Effect.fn("DesktopUpdateMarker.publish")(function* (markerFile: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const startedAt = yield* Clock.currentTimeMillis;
  const contents = yield* encodeUpdateMarker({
    startedAt,
    expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  });
  // Renamed into place: a launch must never read a half-written marker.
  const temporary = `${markerFile}.tmp`;
  yield* fileSystem.writeFileString(temporary, contents);
  yield* fileSystem.rename(temporary, markerFile);
});

/** When the update that left this marker handed off and when the marker lapses, if one is there. */
export const read = Effect.fn("DesktopUpdateMarker.read")(function* (markerFile: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const marker = yield* fileSystem
    .readFileString(markerFile)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(UpdateMarker)), Effect.option);
  return Option.filter(
    marker,
    ({ startedAt, expiresAt }) =>
      Number.isFinite(startedAt) && Number.isFinite(expiresAt) && expiresAt > startedAt,
  );
});

export class DesktopUpdateMarker extends Context.Service<
  DesktopUpdateMarker,
  {
    /**
     * Remaining SSH launch wait in ms, capped at this build's TTL.
     * Read-only: a newer update may have just replaced the marker.
     */
    readonly remainingWait: (markerFile: string) => Effect.Effect<Option.Option<number>>;
  }
>()("t3/desktopUpdate/DesktopUpdateMarker") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;

  const remainingWait: DesktopUpdateMarker["Service"]["remainingWait"] = Effect.fn(
    "DesktopUpdateMarker.remainingWait",
  )(function* (markerFile) {
    const marker = yield* fileSystem
      .readFileString(markerFile)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(UpdateMarker)), Effect.option);
    // Sampled after the read so a marker published mid-read is not seen as future-dated.
    const now = yield* Clock.currentTimeMillis;
    if (Option.isSome(marker)) {
      const { startedAt, expiresAt } = marker.value;
      if (
        Number.isFinite(startedAt) &&
        Number.isFinite(expiresAt) &&
        startedAt <= now &&
        expiresAt > now &&
        expiresAt > startedAt
      ) {
        return Option.some(Math.min(expiresAt - now, DESKTOP_UPDATE_IN_PROGRESS_TTL_MS));
      }
    }
    return Option.none();
  });

  return DesktopUpdateMarker.of({ remainingWait });
});

export const layer = Layer.effect(DesktopUpdateMarker, make);
