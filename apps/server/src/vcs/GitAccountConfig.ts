import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

type Read = Effect.Effect<ReadonlyArray<readonly [key: string, value: string]>>;

const none: Read = Effect.succeed([]);

/**
 * Git config for commands that contact a remote, so Git signs in as the account Settings chose.
 * The source control drivers know the accounts but are built on the Git driver, so they connect
 * themselves here once they exist.
 */
export class GitAccountConfig extends Context.Reference<{
  readonly read: Read;
  readonly connect: (read: Read) => Effect.Effect<void>;
}>("t3/vcs/GitAccountConfig", {
  defaultValue: () => ({ read: none, connect: () => Effect.void }),
}) {}

export const layer = Layer.sync(GitAccountConfig, () => {
  let connected = none;
  return {
    read: Effect.suspend(() => connected),
    connect: Effect.fnUntraced(function* (read) {
      yield* Effect.sync(() => {
        connected = read;
      });
    }),
  };
});
