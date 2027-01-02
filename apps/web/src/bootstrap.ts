import { isGuestPage } from "./guestPage";
import { showBootError } from "./lib/bootError";
import {
  chunkLoadState,
  handleChunkLoadErrors,
  preloadChunk,
  trackRequiredChunkLoad,
} from "./lib/chunkReloadGuard";

handleChunkLoadErrors();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
export const boot = trackRequiredChunkLoad(() => import("./main"))
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });

// The hosted page connects to a different origin. Start its normal runtime while the UI loads.
// Leave links with sign-in or pairing data for the app to process first.
if (
  import.meta.env.VITE_HOSTED_APP_CHANNEL &&
  !window.location.hash &&
  !window.location.search &&
  !isGuestPage()
) {
  preloadChunk(async () => {
    const { startHostedConnection } = await import("./connection/startHostedConnection");
    const release = startHostedConnection();
    if (release) void boot.then(release);
  });
}
