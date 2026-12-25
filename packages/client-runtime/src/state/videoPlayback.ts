import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

const CHECK_INTERVAL = "1 second";
/** Past this the original starts instead of waiting for an answer. */
const CHECK_TIMEOUT = "4 seconds";
const STATUS_IDLE_TTL = Duration.minutes(5);

export interface VideoPlayback {
  readonly url: string;
  /** Whether the host said it can be played when it issued the URL. */
  readonly ready: boolean;
}

type FetchHead = (
  url: string,
  options: { readonly method: "HEAD"; readonly signal: AbortSignal },
) => Promise<Pick<Response, "status">>;

/** `checking` lasts for one round trip; `unavailable` means the original is the one to play. */
export type VideoPlaybackStatus = "checking" | "preparing" | "ready" | "unavailable";

/** Asks the host for the smaller copy at `playbackUrl`, which also makes it start on one. */
const checkVideoPlayback = (fetchHead: FetchHead, playbackUrl: string) =>
  Effect.promise(async (signal): Promise<VideoPlaybackStatus> => {
    try {
      const { status } = await fetchHead(playbackUrl, { method: "HEAD", signal });
      if (status === 200) return "ready";
      return status === 202 ? "preparing" : "unavailable";
    } catch {
      // A dropped request says nothing about the copy.
      return "preparing";
    }
  }).pipe(
    // A slow link is the reason to want the copy, so keep asking.
    Effect.timeoutOption(CHECK_TIMEOUT),
    Effect.map(Option.getOrElse((): VideoPlaybackStatus => "preparing")),
  );

/** Follows the smaller copy of a video until it can be played. Null reads as `unavailable`. */
export function makeVideoPlaybackStatusAtom(fetchHead: FetchHead) {
  const unavailable = Atom.make((): VideoPlaybackStatus => "unavailable");
  const ready = Atom.make((): VideoPlaybackStatus => "ready");
  const family = Atom.family((playbackUrl: string) => {
    const status = Atom.make(
      Stream.fromEffectSchedule(
        checkVideoPlayback(fetchHead, playbackUrl),
        Schedule.spaced(CHECK_INTERVAL),
      ).pipe(Stream.takeUntil((current) => current !== "preparing")),
    );
    return Atom.make((get): VideoPlaybackStatus =>
      AsyncResult.getOrElse(get(status), () => "checking"),
    ).pipe(Atom.setIdleTTL(STATUS_IDLE_TTL), Atom.withLabel("video-playback-status"));
  });
  return (playback: VideoPlayback | null | undefined) => {
    if (!playback) return unavailable;
    return playback.ready ? ready : family(playback.url);
  };
}

/** The URL to start a video from now: the smaller copy if it is ready, otherwise the original. */
export async function readyVideoUrl(
  fetchHead: FetchHead,
  video: { readonly url: string; readonly playback?: VideoPlayback | undefined },
): Promise<string> {
  const { url, playback } = video;
  if (playback === undefined) return url;
  if (playback.ready) return playback.url;
  const status = await Effect.runPromise(checkVideoPlayback(fetchHead, playback.url));
  return status === "ready" ? playback.url : url;
}
