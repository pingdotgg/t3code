import * as Effect from "effect/Effect";

import { preloadPages } from "./components/App.ts";

// Node's navigator reports the host OS; tests press macOS shortcuts (Meta as Mod) on every host.
Object.defineProperty(globalThis.navigator, "platform", { value: "MacIntel", configurable: true });

// Play tests navigate synchronously; lazy pages must already be loaded.
await Effect.runPromise(preloadPages);
