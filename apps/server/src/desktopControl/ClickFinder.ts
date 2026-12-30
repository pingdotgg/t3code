// oxlint-disable-next-line effecttsgo/node-builtin-import -- a per-process id for the click finder's frame buffer
import * as NodeCrypto from "node:crypto";

import type { DesktopClickFinderStatus } from "@t3tools/contracts/desktopControl";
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

import * as KevBinding from "../bots/KevBinding.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";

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

/** A failure's kind for telemetry, which never gets the words. */
const ClickFinderFailure = Schema.Literals([
  "timeout",
  "busy",
  "offline",
  "sign-in-required",
  "not-configured",
  "unsupported",
  "not-found",
  "refused",
  "other",
]);

/** Why a description could not become a point, in words for the agent. */
export class ClickFinderError extends Schema.TaggedError<ClickFinderError>()("ClickFinderError", {
  reason: Schema.String,
  code: Schema.optionalKey(ClickFinderFailure),
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Holo-3.1 turns "the Send button" into a point on a screenshot. It runs behind an OpenAI-style
 * chat API (docs/internals/19_desktop-control.md), either directly at a configured URL or proxied
 * through the signed-in TruSphere account; its answer is 0–1000 on each axis.
 */
export class ClickFinder extends Context.Service<
  ClickFinder,
  {
    readonly configured: Effect.Effect<boolean>;
    readonly locate: (
      frame: Frame,
      description: string,
      /** Told, while the answer is taking long, that other people's clicks are the reason. */
      onBusy?: (people: number) => Effect.Effect<void>,
      /** Fails rather than send the frame to TruSphere, which gets screenshots for clicks only. */
      directOnly?: boolean,
    ) => Effect.Effect<{ readonly x: number; readonly y: number }, ClickFinderError>;
    /**
     * Reads a frame ahead of a click so the click finds it cached. Never fails or waits long.
     * Does nothing for TruSphere, which gets screenshots for clicks only.
     */
    readonly prefetch: (source: Frame | CachedTile) => Effect.Effect<void>;
    /** Never fails: a TruSphere that cannot be asked is `unreachable`. */
    readonly status: Effect.Effect<DesktopClickFinderStatus>;
    /**
     * Whether it takes the listening stream. Only one at a configured URL does: the stream stays
     * on our own network, so for TruSphere the four members below do nothing.
     */
    readonly streams: Effect.Effect<boolean>;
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

export const TRUSPHERE_CLICK_FINDER_PATH = "/api/v1/trucode/click-finder/v1/chat/completions";
const TRUSPHERE_CLICK_FINDER_STATUS_PATH = "/api/v1/trucode/click-finder/availability";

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
const decodeCompletionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Completion));

const Availability = Schema.Struct({
  data: Schema.Struct({
    available: Schema.Boolean,
    usage: Schema.optional(Schema.Struct({ people: Schema.Int, waiting: Schema.Int })),
  }),
});
const decodeBusyRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.Literal("CLICK_FINDER_BUSY") })),
);

const STATUS_TIMEOUT_MS = 5_000;
/** An unhurried click has its answer by now, so one that has not may be waiting in line. */
const BUSY_CHECK_AFTER = Duration.seconds(1);
const BUSY_CHECK_EVERY = Duration.seconds(2);
const LOCATE_TIMEOUT = Duration.seconds(30);
const PREFETCH_TIMEOUT = Duration.seconds(15);
const UPLOAD_TIMEOUT = Duration.seconds(10);
/** Between tries at a configured address that does not answer, for frames nobody waits for. */
const RETRY_AFTER_MS = 30_000;
const LOCATE_TIMEOUT_MS = 30_000;
const textDecoder = new TextDecoder();

type ClickFinderTarget =
  | { readonly kind: "direct"; readonly url: string; readonly frames: string; readonly key: string }
  | { readonly kind: "trusphere"; readonly client: SignedHttpClient.SignedHttpClient["Service"] };

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settings = yield* ServerSettingsService;
  const signedHttp = yield* Effect.serviceOption(SignedHttpClient.SignedHttpClient);
  const binding = yield* Effect.serviceOption(KevBinding.KevBinding);
  const recordTandem = yield* TandemTelemetry.recorder;

  const signedIn = Option.match(binding, {
    onNone: () => Effect.succeed(true),
    onSome: ({ account }) => Effect.map(account, Option.isSome),
  });

  /** The TruSphere proxy, if the user lets clicks go there. */
  const throughTruSphere = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current) || !current.value.desktopControlClickFinderViaTruSphere) {
      return undefined;
    }
    if (Option.isNone(signedHttp)) return undefined;
    const base = yield* signedHttp.value.baseUrl.pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(base)) return undefined;
    if (!(yield* signedIn)) return "signed-out" as const;
    return { kind: "trusphere", client: signedHttp.value } as const;
  });
  /** Takes the clicks a configured address does not answer. */
  const standIn = throughTruSphere.pipe(
    Effect.map((target) => (target === "signed-out" ? undefined : target?.client)),
  );

  /** Where clicks go: undefined when nowhere, "signed-out" when a sign-in would do. */
  const route: Effect.Effect<ClickFinderTarget | "signed-out" | undefined> = Effect.gen(
    function* () {
      const current = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(current)) return undefined;

      // A configured direct URL always wins over the TruSphere proxy.
      const address = current.value.desktopControlClickFinderUrl.trim();
      if (address !== "") {
        const url = address.replace(/\/+$/, "");
        // A mistyped address must not send the screen to TruSphere instead.
        if (!URL.canParse(url)) return undefined;
        const key = yield* requireSettingsSecretLiteral(
          current.value.desktopControlClickFinderKey,
          current.value.secretProviders,
        ).pipe(Effect.orElseSucceed(() => ""));
        return {
          kind: "direct",
          url: `${url}/v1/chat/completions`,
          frames: `${url}/v1/frames`,
          key,
        } as const;
      }

      return yield* throughTruSphere;
    },
  );
  const endpoint = route.pipe(
    Effect.map((target) => (target === "signed-out" ? undefined : target)),
  );

  /** The configured address that did not answer last time, and when. */
  let silent: { readonly url: string; readonly at: number } | undefined;
  /** Whether to leave a frame out: thousands of failing uploads help nobody. */
  const resting = (target: { readonly url: string }) =>
    Effect.map(
      Clock.currentTimeMillis,
      (now) => silent?.url === target.url && now - silent.at < RETRY_AFTER_MS,
    );
  const noting =
    ({ url }: { readonly url: string }) =>
    <A, E, R>(request: Effect.Effect<A, E, R>) =>
      request.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (silent?.url === url) silent = undefined;
          }),
        ),
        Effect.tapError(() =>
          Effect.gen(function* () {
            const isNew = silent?.url !== url;
            silent = { url, at: yield* Clock.currentTimeMillis };
            if (isNew) yield* Effect.logWarning("The configured click finder does not answer");
          }),
        ),
      );

  const send = (request: HttpClientRequest.HttpClientRequest, key: string) =>
    request.pipe(
      HttpClientRequest.acceptJson,
      key === "" ? (unsigned) => unsigned : HttpClientRequest.bearerToken(key),
      http.execute,
      // A redirect could carry the key to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  const postDirect = (target: { readonly url: string; readonly key: string }, payload: unknown) =>
    send(
      HttpClientRequest.post(target.url).pipe(HttpClientRequest.bodyJsonUnsafe(payload)),
      target.key,
    ).pipe(noting(target));

  const postTruSphere = (
    client: SignedHttpClient.SignedHttpClient["Service"],
    payload: unknown,
    timeoutMillis: number,
  ) =>
    client.execute({
      method: "POST",
      path: TRUSPHERE_CLICK_FINDER_PATH,
      json: payload,
      timeoutMillis,
      label: "tandem-click-finder",
    });

  const configured = endpoint.pipe(Effect.map((target) => target !== undefined));

  const statusFrom = (client: SignedHttpClient.SignedHttpClient["Service"]) =>
    client
      .json(
        {
          method: "GET",
          path: TRUSPHERE_CLICK_FINDER_STATUS_PATH,
          timeoutMillis: STATUS_TIMEOUT_MS,
          label: "tandem-click-finder",
        },
        Availability,
      )
      .pipe(
        Effect.map(({ data }): DesktopClickFinderStatus => {
          if (!data.available) return { state: "offline" };
          return { state: "online", people: 0, waiting: 0, ...data.usage };
        }),
        Effect.orElseSucceed((): DesktopClickFinderStatus => ({ state: "unreachable" })),
      );

  const status = route.pipe(
    Effect.flatMap((target): Effect.Effect<DesktopClickFinderStatus> => {
      if (target === undefined) return Effect.succeed({ state: "off" });
      if (target === "signed-out") return Effect.succeed({ state: "signed-out" });
      if (target.kind !== "direct") return statusFrom(target.client);
      if (silent?.url !== target.url) return Effect.succeed({ state: "direct" });
      return standIn.pipe(
        Effect.flatMap((client): Effect.Effect<DesktopClickFinderStatus> =>
          client === undefined ? Effect.succeed({ state: "offline" }) : statusFrom(client),
        ),
        Effect.map((status) => (status.state === "online" ? { ...status, standIn: true } : status)),
      );
    }),
  );

  const streams = endpoint.pipe(Effect.map((target) => target?.kind === "direct"));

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
      if (target?.kind !== "direct" || stream !== started || (yield* resting(target))) return;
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
      ).pipe(noting(target), Effect.timeout(UPLOAD_TIMEOUT));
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
    streams.pipe(
      Effect.map((on) =>
        on ? [...held.values()].filter((tile) => tile.displayId === displayId) : [],
      ),
    );

  const asking = (source: Frame | CachedTile) =>
    "data" in source ? source : { frameId: source.frameId, machineId };

  /** Asks about a frame sent inline, or one the server holds, which is none when it has gone. */
  const lookUp = Effect.fn("ClickFinder.lookUp")(function* (
    target: Effect.Success<typeof route>,
    source: Frame | CachedTile,
    description: string,
    onBusy: (people: number) => Effect.Effect<void>,
    directOnly: boolean,
    onStandIn: () => void,
  ) {
    if (target === "signed-out") {
      return yield* new ClickFinderError({
        reason:
          "Clicking by description needs the user to sign in to TruSphere in The Hub. Use X Y instead.",
        code: "sign-in-required",
      });
    }
    if (target === undefined) {
      return yield* new ClickFinderError({
        reason:
          "Clicking by description needs a click finder, which the user sets up in The Hub Settings → Tandem. Use X Y instead.",
        code: "not-configured",
      });
    }
    if (directOnly && target.kind !== "direct") {
      return yield* new ClickFinderError({
        reason: "The click finder takes only clicks through TruSphere, not moves. Use X Y instead.",
        code: "unsupported",
      });
    }
    const failed = (why: string, code: typeof ClickFinderFailure.Type) =>
      new ClickFinderError({ reason: `The click finder ${why}. Use X Y instead.`, code });
    const payload = body(asking(source), description, false);

    const response =
      target.kind === "direct"
        ? yield* postDirect(target, payload).pipe(
            Effect.timeoutOrElse({
              duration: LOCATE_TIMEOUT,
              orElse: () => Effect.fail(failed("took too long", "timeout")),
            }),
            Effect.catchTags({ HttpClientError: () => Effect.undefined }),
          )
        : undefined;
    let completion: typeof Completion.Type;
    if (response !== undefined) {
      if (!("data" in source) && (response.status === 404 || response.status === 410)) {
        held.delete(`${source.displayId}/${source.tileId}`);
        return Option.none();
      }
      if (response.status === 401 || response.status === 403) {
        return yield* failed("refused The Hub's key", "refused");
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* failed(`answered ${response.status}`, "other");
      }
      completion = yield* response.json.pipe(
        Effect.flatMap(decodeCompletion),
        Effect.mapError(() => failed("answered in a form The Hub does not read", "other")),
      );
    } else {
      // TruSphere holds no tiles, and a silent address may have lost them.
      if (!("data" in source)) return Option.none();
      const client =
        target.kind === "trusphere" ? target.client : directOnly ? undefined : yield* standIn;
      if (client === undefined) return yield* failed("could not be reached", "offline");
      if (target.kind === "direct") onStandIn();
      // One person's own lookups can queue behind each other; that is not other people's doing.
      const watchBusy = Effect.gen(function* () {
        yield* Effect.sleep(BUSY_CHECK_AFTER);
        while (true) {
          const now = yield* statusFrom(client);
          if (now.state === "online" && now.people > 1 && now.waiting > 0) {
            yield* onBusy(now.people);
          }
          yield* Effect.sleep(BUSY_CHECK_EVERY);
        }
      });
      const response = yield* postTruSphere(client, payload, LOCATE_TIMEOUT_MS).pipe(
        Effect.raceFirst(watchBusy),
        Effect.timeoutOrElse({
          duration: LOCATE_TIMEOUT,
          orElse: () => Effect.fail(failed("took too long", "timeout")),
        }),
        Effect.mapError((error) => {
          if (isClickFinderError(error)) return error;
          if (error.reason === "sign-in-required") {
            return failed("refused The Hub's TruSphere sign-in", "sign-in-required");
          }
          if (error.reason === "not-configured") {
            return failed("needs a TruSphere sign-in", "sign-in-required");
          }
          return failed("could not be reached", "offline");
        }),
      );
      if (response.status === 401 || response.status === 403) {
        return yield* failed("refused The Hub's TruSphere sign-in", "sign-in-required");
      }
      if (
        response.status === 429 &&
        Option.isSome(decodeBusyRefusal(textDecoder.decode(response.body)))
      ) {
        return yield* new ClickFinderError({
          reason:
            "The click finder is busy with other people's clicks, and this one waited too long for its turn. It is not broken: tell the user it is busy, then try again or use X Y.",
          code: "busy",
        });
      }
      if (response.status === 429)
        return yield* failed("is getting too many requests right now", "busy");
      if (response.status === 503) return yield* failed("is offline right now", "offline");
      if (response.status === 404)
        return yield* failed("is not turned on for this user yet", "refused");
      if (response.status < 200 || response.status >= 300) {
        return yield* failed(`answered ${response.status}`, "other");
      }
      completion = yield* decodeCompletionJson(textDecoder.decode(response.body)).pipe(
        Effect.mapError(() => failed("answered in a form The Hub does not read", "other")),
      );
    }

    const text = completion.choices[0].message.content ?? "";
    const point = parsePoint(text);
    if (point === undefined)
      return yield* failed(`gave no point (it said "${text.slice(0, 80)}")`, "not-found");
    return Option.some(point);
  });

  /** `lookUp`, with its outcome and time recorded. A held frame that has gone is not an outcome. */
  const ask = Effect.fn("ClickFinder.ask")(function* (
    source: Frame | CachedTile,
    description: string,
    onBusy: (people: number) => Effect.Effect<void> = () => Effect.void,
    directOnly = false,
  ) {
    const target = yield* route;
    let via = typeof target === "object" ? target.kind : undefined;
    let standIn: true | undefined;
    const onStandIn = () => {
      via = "trusphere";
      standIn = true;
    };
    const began = yield* Clock.currentTimeMillis;
    const report = (outcome: "found" | "failed", reason?: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        recordTandem("tandem.click_finder", { via, standIn, outcome, reason, ms: now - began }),
      );
    return yield* lookUp(target, source, description, onBusy, directOnly, onStandIn).pipe(
      Effect.tap((point) => (Option.isSome(point) ? report("found") : Effect.void)),
      Effect.tapError((error) => report("failed", error.code ?? "other")),
    );
  });

  const locate = Effect.fn("ClickFinder.locate")(function* (
    frame: Frame,
    description: string,
    onBusy?: (people: number) => Effect.Effect<void>,
    directOnly?: boolean,
  ) {
    const point = yield* ask(frame, description, onBusy, directOnly);
    // Only a held frame can be gone.
    return Option.getOrThrow(point);
  });

  const prefetch = Effect.fn("ClickFinder.prefetch")(
    function* (source: Frame | CachedTile) {
      const target = yield* endpoint;
      if (target?.kind !== "direct" || (yield* resting(target))) return;
      yield* postDirect(target, body(asking(source), "", true));
    },
    Effect.timeout(PREFETCH_TIMEOUT),
    (reading) => Effect.ignore(reading),
  );

  const locateCached = Effect.fn("ClickFinder.locateCached")(
    (tile: CachedTile, description: string) => ask(tile, description),
  );

  return ClickFinder.of({
    configured,
    locate,
    prefetch,
    status,
    streams,
    upload,
    endStream,
    tiles,
    locateCached,
  });
});

export const layer = Layer.effect(ClickFinder, make).pipe(Layer.provide(FetchHttpClient.layer));

/** For Settings; a server built without the click finder (tests, the CLI) answers that it is off. */
export const statusOf = (
  finder: Option.Option<ClickFinder["Service"]>,
): Effect.Effect<DesktopClickFinderStatus> =>
  Option.match(finder, {
    onNone: () => Effect.succeed({ state: "off" }),
    onSome: (found) => found.status,
  });
