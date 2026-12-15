import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

// Long enough for the first connect after startup, too short to outlive a server restart.
const HANDOFF_TTL_MS = 5_000;

let handoff: {
  readonly httpBaseUrl: string;
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly atMs: number;
} | null = null;

export const rememberPrimaryDescriptor = Effect.fnUntraced(function* (
  httpBaseUrl: string,
  descriptor: ExecutionEnvironmentDescriptor,
) {
  handoff = { httpBaseUrl, descriptor, atMs: yield* Clock.currentTimeMillis };
});

/** Hands the registration's descriptor read to one connect; every later connect reads again. */
export const takePrimaryDescriptor = Effect.fnUntraced(function* (httpBaseUrl: string) {
  const taken = handoff;
  handoff = null;
  return taken !== null &&
    taken.httpBaseUrl === httpBaseUrl &&
    (yield* Clock.currentTimeMillis) - taken.atMs <= HANDOFF_TTL_MS
    ? Option.some(taken.descriptor)
    : Option.none<ExecutionEnvironmentDescriptor>();
});
