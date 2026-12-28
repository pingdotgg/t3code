import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

type Variables = Readonly<Record<string, Redacted.Redacted<string>>>;

/**
 * Variables for a Git command that contacts a remote, so a forge CLI acting as Git's credential
 * helper answers for the account Settings chose. `remoteUrl` runs only when a choice may apply.
 */
export type ForRemote = (
  cwd: string,
  remoteUrl: Effect.Effect<string | null>,
) => Effect.Effect<Variables>;

const none: ForRemote = () => Effect.succeed({});

/**
 * The source control drivers know the accounts but are built on the Git driver, so they connect
 * themselves here once they exist.
 */
export class GitRemoteEnvironment extends Context.Reference<{
  readonly forRemote: ForRemote;
  readonly connect: (forRemote: ForRemote) => Effect.Effect<void>;
}>("t3/vcs/GitRemoteEnvironment", {
  defaultValue: () => ({ forRemote: none, connect: () => Effect.void }),
}) {}

export const layer = Layer.sync(GitRemoteEnvironment, () => {
  let connected = none;
  return {
    forRemote: Effect.fnUntraced(function* (cwd, remoteUrl) {
      return yield* connected(cwd, remoteUrl);
    }),
    connect: Effect.fnUntraced(function* (forRemote) {
      yield* Effect.sync(() => {
        connected = forRemote;
      });
    }),
  };
});
