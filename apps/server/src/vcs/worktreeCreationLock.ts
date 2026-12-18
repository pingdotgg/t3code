import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { isProcessAlive } from "../serverRuntimeState.ts";

// ServerOwnership admits one process per state directory. A different run id alone
// proves nothing: a separate T3 home can be creating a checkout in the same repository.
export const RunId = Context.Reference<string>("t3/vcs/worktreeCreationLock/RunId", {
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid -- The process-wide default is synchronous.
  defaultValue: () => globalThis.crypto.randomUUID(),
});

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const OWNED_REASON = new RegExp(`^t3-create-(${UUID})-${UUID}$`);

export const directory = "worktree-creations";

const Marker = Schema.Struct({
  repositoryPath: Schema.String,
  commonDir: Schema.String,
  worktreePath: Schema.String,
  gitPid: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(0x7fffffff)),
});
export const encodeMarker = Schema.encodeEffect(Schema.fromJsonString(Marker));
const decodeMarker = Schema.decodeEffect(Schema.fromJsonString(Marker));

// A checkout or its post-checkout hook can outlive a killed server. Track the
// Git child across ordinary, sparse and cached checkouts, scoped to this creation.
export const OnSpawn = Context.Reference<((pid: number) => Effect.Effect<void>) | undefined>(
  "t3/vcs/worktreeCreationLock/OnSpawn",
  { defaultValue: () => undefined },
);

export const readAbandoned = Effect.fn("WorktreeCreationLock.readAbandoned")(
  function* (stateDir: string, reason: string) {
    const runId = OWNED_REASON.exec(reason)?.[1];
    if (runId === undefined || runId === (yield* RunId)) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const marker = path.join(stateDir, directory, reason);
    const owner = yield* fs.readFileString(marker).pipe(Effect.flatMap(decodeMarker));
    return isProcessAlive(owner.gitPid) ? undefined : { ...owner, marker };
  },
  Effect.orElseSucceed(() => undefined),
);

export const abandonedMarker = Effect.fn("WorktreeCreationLock.abandonedMarker")(
  function* (stateDir: string, reason: string, commonDir: string, worktreePath: string) {
    const owner = yield* readAbandoned(stateDir, reason);
    if (!owner) return undefined;
    const fs = yield* FileSystem.FileSystem;
    if (owner.commonDir !== (yield* fs.realPath(commonDir))) return undefined;
    if ((yield* fs.realPath(owner.worktreePath)) !== worktreePath) return undefined;
    return owner.marker;
  },
  Effect.orElseSucceed(() => undefined),
);
