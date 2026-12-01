import * as Effect from "effect/Effect";

import { preloadPages } from "./components/App.ts";

// Play tests navigate synchronously; lazy pages must already be loaded.
await Effect.runPromise(preloadPages);
