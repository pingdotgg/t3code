import { showBootError } from "./lib/bootError";
import { reloadOnChunkLoadError } from "./lib/chunkReloadGuard";

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = import(/* webpackChunkName: "app-main" */ "./main")
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!reloadOnChunkLoadError(error)) showBootError(error);
  });
