import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

const randomBytes = Effect.all(
  Array.from({ length: 16 }, () => Random.nextIntBetween(0, 256, { halfOpen: true })),
);

const formatUuid = (bytes: Array<number>, version: number) => {
  bytes[6] = (bytes[6]! & 0x0f) | (version << 4);
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

export const randomUuidV4 = randomBytes.pipe(Effect.map((bytes) => formatUuid(bytes, 4)));

// RFC 9562 v7: a 48-bit millisecond prefix keeps ids inserted together next to each other in an index.
export const randomUuidV7 = Effect.all([Clock.currentTimeMillis, randomBytes]).pipe(
  Effect.map(([millis, bytes]) => {
    for (let index = 5, rest = millis; index >= 0; index--, rest = Math.floor(rest / 256)) {
      bytes[index] = rest % 256;
    }
    return formatUuid(bytes, 7);
  }),
);
