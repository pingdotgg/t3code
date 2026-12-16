import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { detachStackFrame } from "./git/detachStackFrame.ts";

// A cached failure keeps the lookup's stack, including lazy caller frames, until eviction.
export const get = <K, A, E, R>(cache: Cache.Cache<K, A, E, R>, key: K) =>
  // The success probe never forks. Keep hot hits from materializing the entire caller stack.
  Effect.flatMap(Cache.getSuccess(cache, key), (hit) =>
    Option.isSome(hit) ? Effect.succeed(hit.value) : detachStackFrame(Cache.get(cache, key)),
  );
