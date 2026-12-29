// oxlint-disable-next-line effecttsgo/node-builtin-import -- a per-process id for the click finder's frame buffer
import * as NodeCrypto from "node:crypto";

import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { ServerSettingsService } from "../serverSettings.ts";

/** A JPEG frame of one display, as sent to the agent and to the click finder. */
export interface Frame {
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

/** Part of one display, in display-local points from its top-left corner. */
export interface TileRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** A changed tile the helper sent while the mic is on. */
export interface StreamFrame {
  readonly displayId: number;
  readonly tileId: string;
  readonly frameId: string;
  readonly rect: TileRect;
  readonly width: number;
  readonly height: number;
  /** On the helper's monotonic clock. */
  readonly capturedAt: number;
  /** Base64 JPEG. */
  readonly jpeg: string;
}

/** A tile the click finder holds, still the newest of its part of the screen. */
export interface CachedTile extends Omit<StreamFrame, "jpeg"> {
  /** When the server got it, on its own clock. */
  readonly takenAt: number;
}

/** The click finder's 0–1000 answer on a tile, as a global display point. */
export const tileToGlobal = (
  display: { readonly x: number; readonly y: number },
  rect: TileRect,
  point: { readonly x: number; readonly y: number },
) => ({
  x: display.x + rect.x + (point.x / 1000) * rect.w,
  y: display.y + rect.y + (point.y / 1000) * rect.h,
});

/** The tile whose middle is nearest a display-local point, among those that hold it. */
export const tileAround = <T extends { readonly rect: TileRect }>(
  tiles: ReadonlyArray<T>,
  point: { readonly x: number; readonly y: number },
): T | undefined => {
  const off = ({ rect }: T) =>
    Math.hypot(rect.x + rect.w / 2 - point.x, rect.y + rect.h / 2 - point.y);
  return tiles
    .filter(
      ({ rect }) =>
        point.x >= rect.x &&
        point.x <= rect.x + rect.w &&
        point.y >= rect.y &&
        point.y <= rect.y + rect.h,
    )
    .toSorted((a, b) => off(a) - off(b))[0];
};

/** Why a description could not become a point, in words for the agent. */
export class ClickFinderError extends Schema.TaggedError<ClickFinderError>()("ClickFinderError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Holo-3.1 turns "the Send button" into a point on a screenshot. It runs behind an OpenAI-style
 * chat API (docs/internals/19_desktop-control.md); its answer is 0–1000 on each axis.
 */
export class ClickFinder extends Context.Service<
  ClickFinder,
  {
    readonly configured: Effect.Effect<boolean>;
    readonly locate: (
      frame: Frame,
      description: string,
    ) => Effect.Effect<{ readonly x: number; readonly y: number }, ClickFinderError>;
    /** Reads a frame ahead of a click so the click finds it cached. Never fails or waits long. */
    readonly prefetch: (source: Frame | CachedTile) => Effect.Effect<void>;
    /**
     * Puts a changed tile in the click finder's memory. Dropped, never queued, while the tile's
     * last upload is still going or the server says it is busy. Never fails.
     */
    readonly upload: (frame: StreamFrame) => Effect.Effect<void>;
    /** The mic went off: the click finder forgets this Mac's tiles. Never fails. */
    readonly endStream: Effect.Effect<void>;
    /** The tiles of a display the click finder can be asked about without sending them again. */
    readonly tiles: (displayId: number) => Effect.Effect<ReadonlyArray<CachedTile>>;
    /** `locate` on a tile the click finder holds; none when it no longer does. */
    readonly locateCached: (
      tile: CachedTile,
      description: string,
    ) => Effect.Effect<Option.Option<{ readonly x: number; readonly y: number }>, ClickFinderError>;
  }
>()("t3/desktopControl/ClickFinder") {}

// H Company's grounding prompt and schema for Holo-3.1; the full schema gives cleaner JSON than
// a short one.
const SCHEMA = JSON.stringify({
  properties: {
    x: {
      description: "X coordinate as integer in [0, 1000]",
      maximum: 1000,
      minimum: 0,
      title: "X",
      type: "integer",
    },
    y: {
      description: "Y coordinate as integer in [0, 1000]",
      maximum: 1000,
      minimum: 0,
      title: "Y",
      type: "integer",
    },
  },
  required: ["x", "y"],
  title: "VisualLocalizerOutput",
  type: "object",
});
const PROMPT = `Localize an element on the GUI image according to the provided target and output a click position.\n * You must output a valid JSON following the format: ${SCHEMA}\n Your target is:\n`;

const isClickFinderError = Schema.is(ClickFinderError);

/** `source` is the frame to send, or the id of one the click finder holds. */
const body = (
  source: Frame | { readonly frameId: string; readonly machineId: string },
  target: string,
  prefetch: boolean,
) => ({
  model: "holo-3.1",
  temperature: 0,
  max_tokens: 48,
  chat_template_kwargs: { enable_thinking: false },
  ...(prefetch ? { truhub_prefetch: true } : {}),
  ...("data" in source
    ? {}
    : { truhub_frame_id: source.frameId, truhub_machine_id: source.machineId }),
  messages: [
    {
      role: "user",
      content: [
        ...("data" in source
          ? [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${source.data}` } }]
          : []),
        { type: "text", text: PROMPT + target },
      ],
    },
  ],
});

/** Holo's x and y, even from slightly broken JSON such as `{"x":197, 48}`. */
export const parsePoint = (text: string): { x: number; y: number } | undefined => {
  const named = /"?x"?\s*[:=]\s*(\d+(?:\.\d+)?)[\s\S]*?"?y"?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(text);
  const numbers = named ? [named[1], named[2]] : (text.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 2);
  if (numbers.length < 2) return undefined;
  const [x, y] = numbers.map(Number) as [number, number];
  return x >= 0 && x <= 1000 && y >= 0 && y <= 1000 ? { x, y } : undefined;
};

const Completion = Schema.Struct({
  choices: Schema.NonEmptyArray(
    Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) }),
  ),
});
const decodeCompletion = Schema.decodeUnknownEffect(Completion);

const LOCATE_TIMEOUT = Duration.seconds(30);
const PREFETCH_TIMEOUT = Duration.seconds(15);
const UPLOAD_TIMEOUT = Duration.seconds(10);

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settings = yield* ServerSettingsService;

  const endpoint = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return undefined;
    const url = current.value.desktopControlClickFinderUrl.trim().replace(/\/+$/, "");
    if (url === "" || !URL.canParse(url)) return undefined;
    const key = yield* requireSettingsSecretLiteral(
      current.value.desktopControlClickFinderKey,
      current.value.secretProviders,
    ).pipe(Effect.orElseSucceed(() => ""));
    return { url: `${url}/v1/chat/completions`, frames: `${url}/v1/frames`, key };
  });

  const send = (request: HttpClientRequest.HttpClientRequest, key: string) =>
    request.pipe(
      HttpClientRequest.acceptJson,
      key === "" ? (unsigned) => unsigned : HttpClientRequest.bearerToken(key),
      http.execute,
      // A redirect could carry the key to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  const post = (target: { url: string; key: string }, payload: unknown) =>
    send(
      HttpClientRequest.post(target.url).pipe(HttpClientRequest.bodyJsonUnsafe(payload)),
      target.key,
    );

  const configured = endpoint.pipe(Effect.map((target) => target !== undefined));

  // Names this server's buffer on the click finder; a restart starts an empty one.
  const machineId = NodeCrypto.randomUUID();
  const held = new Map<string, CachedTile>();
  /** The newest frame of each tile, so a late upload never passes for the current screen. */
  const newest = new Map<string, string>();
  const uploading = new Set<string>();
  /** When a tile may be sent again, if the server asked for fewer frames. */
  const due = new Map<string, number>();
  /** Where frames went and have not been wiped since. */
  let sentTo: { readonly frames: string; readonly key: string } | undefined;
  let stream = 0;

  const wipe = (target: { readonly frames: string; readonly key: string }) =>
    send(
      HttpClientRequest.delete(target.frames).pipe(
        HttpClientRequest.setHeader("X-Machine-Id", machineId),
      ),
      target.key,
    ).pipe(Effect.timeout(UPLOAD_TIMEOUT), Effect.ignore);

  const endStream = Effect.suspend(() => {
    stream += 1;
    held.clear();
    newest.clear();
    due.clear();
    const target = sentTo;
    sentTo = undefined;
    return target === undefined ? Effect.void : wipe(target);
  });

  const upload = Effect.fn("ClickFinder.upload")(function* (frame: StreamFrame) {
    const tile = `${frame.displayId}/${frame.tileId}`;
    const started = stream;
    const takenAt = yield* Clock.currentTimeMillis;
    // Another display is streaming now, so the tiles of this one's predecessor no longer update.
    for (const [key, cached] of held) {
      if (cached.displayId !== frame.displayId) held.delete(key);
    }
    held.delete(tile);
    newest.set(tile, frame.frameId);
    if (uploading.has(tile) || takenAt < (due.get(tile) ?? 0)) return;
    uploading.add(tile);
    yield* Effect.gen(function* () {
      const target = yield* endpoint;
      if (target === undefined || stream !== started) return;
      const { jpeg, ...meta } = frame;
      const { x, y, w, h } = meta.rect;
      sentTo = target;
      const response = yield* send(
        HttpClientRequest.put(target.frames).pipe(
          HttpClientRequest.setHeaders({
            "X-Machine-Id": machineId,
            "X-Display-Id": String(meta.displayId),
            "X-Tile-Id": meta.tileId,
            "X-Frame-Id": meta.frameId,
            "X-Tile-Rect": `${x},${y},${w},${h}`,
            "X-Frame-Width": String(meta.width),
            "X-Frame-Height": String(meta.height),
            "X-Captured-At": String(meta.capturedAt),
          }),
          HttpClientRequest.bodyUint8Array(Buffer.from(jpeg, "base64"), "image/jpeg"),
        ),
        target.key,
      ).pipe(Effect.timeout(UPLOAD_TIMEOUT));
      // The mic went off while this was on its way, so the wipe may have run before it arrived.
      if (stream !== started) return yield* wipe(target);
      const maxFps = Number(response.headers["x-max-fps"]);
      if (maxFps > 0) due.set(tile, takenAt + 1000 / maxFps);
      if (response.status >= 200 && response.status < 300 && newest.get(tile) === frame.frameId) {
        held.set(tile, { ...meta, takenAt });
      }
    }).pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => void uploading.delete(tile))));
  });

  const tiles = (displayId: number) =>
    Effect.sync(() => [...held.values()].filter((tile) => tile.displayId === displayId));

  const asking = (source: Frame | CachedTile) =>
    "data" in source ? source : { frameId: source.frameId, machineId };

  /** Asks about a frame sent inline, or one the server holds, which is none when it has gone. */
  const ask = Effect.fn("ClickFinder.ask")(function* (
    source: Frame | CachedTile,
    description: string,
  ) {
    const target = yield* endpoint;
    if (target === undefined) {
      return yield* new ClickFinderError({
        reason:
          "Clicking by description needs a click finder, which the user sets up in The Hub Settings → Tandem. Use X Y instead.",
      });
    }
    const failed = (why: string) =>
      new ClickFinderError({ reason: `The click finder ${why}. Use X Y instead.` });
    const response = yield* post(target, body(asking(source), description, false)).pipe(
      Effect.timeoutOrElse({
        duration: LOCATE_TIMEOUT,
        orElse: () => Effect.fail(failed("took too long")),
      }),
      Effect.mapError((error) =>
        isClickFinderError(error) ? error : failed("could not be reached"),
      ),
    );
    if (!("data" in source) && (response.status === 404 || response.status === 410)) {
      held.delete(`${source.displayId}/${source.tileId}`);
      return Option.none();
    }
    if (response.status === 401 || response.status === 403) {
      return yield* failed("refused The Hub's key");
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* failed(`answered ${response.status}`);
    }
    const completion = yield* response.json.pipe(
      Effect.flatMap(decodeCompletion),
      Effect.mapError(() => failed("answered in a form The Hub does not read")),
    );
    const text = completion.choices[0].message.content ?? "";
    const point = parsePoint(text);
    if (point === undefined) return yield* failed(`gave no point (it said "${text.slice(0, 80)}")`);
    return Option.some(point);
  });

  const locate = Effect.fn("ClickFinder.locate")(function* (frame: Frame, description: string) {
    const point = yield* ask(frame, description);
    // Only a held frame can be gone.
    return Option.getOrThrow(point);
  });

  const prefetch = (source: Frame | CachedTile) =>
    endpoint.pipe(
      Effect.flatMap((target) =>
        target === undefined ? Effect.void : post(target, body(asking(source), "", true)),
      ),
      Effect.timeout(PREFETCH_TIMEOUT),
      Effect.ignore,
    );

  return ClickFinder.of({
    configured,
    locate,
    prefetch,
    upload,
    endStream,
    tiles,
    locateCached: ask,
  });
});

export const layer = Layer.effect(ClickFinder, make).pipe(Layer.provide(FetchHttpClient.layer));
