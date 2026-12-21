import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const TOKEN_PREFIX = "antigravity-oauth-token";

/**
 * `agy login` (1.6) keeps its token under `$HOME/.gemini/antigravity-cli` and ignores GEMINI_HOME
 * and `--gemini-dir`, while ACP reads `<profile>/antigravity-acp`. Sign-in therefore runs under a
 * private home, which also leaves the user's own terminal sign-in alone, and the token then moves
 * into the profile.
 */
export const seedAntigravityLoginHome = Effect.fn("seedAntigravityLoginHome")(function* (input: {
  readonly loginHome: string;
  readonly profileDirectory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cliDirectory = path.join(input.loginHome, ".gemini", "antigravity-cli");
  yield* fs.makeDirectory(cliDirectory, { recursive: true, mode: 0o700 });
  // The GCP project in the profile's settings is what lists a Gemini Enterprise plan.
  const settings = path.join(input.profileDirectory, "antigravity-acp", "settings.json");
  if (yield* fs.exists(settings)) {
    yield* fs.copyFile(settings, path.join(cliDirectory, "settings.json"));
  }
});

/** Replaces the profile's sign-in with the one `agy login` stored in the private home. */
export const storeAntigravityLoginToken = Effect.fn("storeAntigravityLoginToken")(
  function* (input: { readonly loginHome: string; readonly profileDirectory: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const from = path.join(input.loginHome, ".gemini", "antigravity-cli");
    const to = path.join(input.profileDirectory, "antigravity-acp");
    const tokens = (yield* fs.readDirectory(from).pipe(Effect.orElseSucceed(() => []))).filter(
      (name) => name.startsWith(TOKEN_PREFIX),
    );
    if (tokens.length === 0) return;
    yield* fs.makeDirectory(to, { recursive: true, mode: 0o700 });
    const stale = (yield* fs.readDirectory(to)).filter((name) => name.startsWith(TOKEN_PREFIX));
    for (const name of stale) yield* fs.remove(path.join(to, name), { force: true });
    for (const name of tokens) {
      const target = path.join(to, name);
      yield* fs.copyFile(path.join(from, name), target);
      yield* fs.chmod(target, 0o600);
    }
  },
);
