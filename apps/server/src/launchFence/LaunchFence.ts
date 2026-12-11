// @effect-diagnostics nodeBuiltinImport:off -- The standalone launcher resolves fence paths without a Path layer.
/**
 * LaunchFence - the outside operator's record that this account is paused for an update. The
 * server only reads it, live, at each choke point; `dp fence` alone writes and releases it.
 *
 * @module LaunchFence
 */
import * as NodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  LaunchFenceHeldError,
  LaunchFenceHold,
  LaunchFenceRecord,
  LaunchFenceUpdateNotAuthorizedError,
  rfc3339Millis,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export interface LaunchFenceValue {
  /** Whether updates, restarts and publication need a closed fence. Launch refusal ignores it. */
  readonly enforced: boolean;
  /** Reads the record afresh on every call; `null` means the fence is open. */
  readonly read: Effect.Effect<LaunchFenceHold | null>;
}

/**
 * The launch fence. The default is open and unenforced so code and tests that never provide it
 * behave as before; services read it once at construction, so provide it under them.
 */
export const LaunchFence = Context.Reference<LaunchFenceValue>("t3/launchFence/LaunchFence", {
  defaultValue: () => ({ enforced: false, read: Effect.succeed(null) }),
});

const refusalCounts = new WeakMap<LaunchFenceValue, number>();

export const launchRefusalCount = Effect.map(LaunchFence, (fence) => refusalCounts.get(fence) ?? 0);

export const readForLaunch = Effect.gen(function* () {
  const fence = yield* LaunchFence;
  const hold = yield* fence.read;
  if (hold !== null) refusalCounts.set(fence, (refusalCounts.get(fence) ?? 0) + 1);
  return hold;
});

/** Fails for every state but open: held, stale and unreadable all stop new launches. */
export const refuseLaunch = Effect.gen(function* () {
  const hold = yield* readForLaunch;
  if (hold !== null) return yield* new LaunchFenceHeldError({ hold });
});

const notAuthorized = (hold: LaunchFenceHold | null) =>
  hold === null || hold.state === "closed"
    ? new LaunchFenceUpdateNotAuthorizedError({ cause: "open" })
    : new LaunchFenceUpdateNotAuthorizedError({ cause: hold.state, hold });

/**
 * Null only for a closed fence. A stale or unreadable record keeps blocking launches but never
 * authorizes an update.
 */
export const updateAuthorization = (
  hold: LaunchFenceHold | null,
): LaunchFenceUpdateNotAuthorizedError | null =>
  hold?.state === "closed" ? null : notAuthorized(hold);

/** The one predicate every update path uses: the fence must be readable, ours and unexpired. */
export const requireValidClosedFence = Effect.gen(function* () {
  const hold = yield* (yield* LaunchFence).read;
  if (hold?.state === "closed") return hold;
  return yield* notAuthorized(hold);
});

const decodeJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));
const decodeRecord = Schema.decodeUnknownExit(LaunchFenceRecord);

const unreadable = (reason: string): LaunchFenceHold => ({ state: "unreadable", reason });

// A Windows or POSIX separator, or a parent reference, would let the account leave the directory.
const isUsableAccount = (account: string) =>
  account.length > 0 && !/[\\/]/.test(account) && !account.includes("..");

const classify = (content: string, account: string, nowMillis: number): LaunchFenceHold => {
  if (content.trim() === "") return unreadable("the file is empty");
  const json = decodeJson(content);
  if (Exit.isFailure(json)) return unreadable("the file is not valid JSON");
  const version =
    typeof json.value === "object" && json.value !== null && "v" in json.value
      ? json.value.v
      : undefined;
  if (typeof version === "number" && version > 1) {
    return unreadable("the file was written by a newer version");
  }
  const decoded = decodeRecord(json.value);
  if (Exit.isFailure(decoded)) return unreadable("the file is not a valid fence record");
  const { token_sha256: _digest, ...record } = decoded.value;
  if (record.account !== account) return unreadable("the file belongs to another account");
  const expiresAt = rfc3339Millis(record.expires_at);
  if (expiresAt === undefined) return unreadable("the file is not a valid fence record");
  return { state: nowMillis >= expiresAt ? "stale" : "closed", record };
};

/** Reads `<dir>/<account>.json` on every call; nothing is cached. */
export const make = Effect.fn("LaunchFence.make")(function* (options: {
  readonly dir: string;
  readonly account: string;
  readonly enforced: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const read: LaunchFenceValue["read"] = !isUsableAccount(options.account)
    ? Effect.succeed(unreadable("the fence account name is not usable"))
    : Effect.gen(function* () {
        const path = NodePath.join(options.dir, `${options.account}.json`);
        const nowMillis = yield* Clock.currentTimeMillis;
        return yield* fs.readFileString(path).pipe(
          Effect.match({
            onSuccess: (content) => classify(content, options.account, nowMillis),
            onFailure: (error) =>
              error.reason._tag === "NotFound" ? null : unreadable("the file cannot be read"),
          }),
        );
      });
  return { enforced: options.enforced, read } satisfies LaunchFenceValue;
});

const nonEmpty = (value: string | undefined) =>
  value === undefined || value === "" ? undefined : value;

/** Where the coordinator wrote the record, derived from this process's own environment. */
export const resolveLocation = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const home = nonEmpty(env.HOME) ?? (yield* HostProcess.HomeDirectory);
  const uid = yield* HostProcess.UserId;
  const stateHome = nonEmpty(env.XDG_STATE_HOME) ?? NodePath.join(home, ".local", "state");
  const enforced = yield* Config.Boolean("T3CODE_LAUNCH_FENCE_ENFORCE").pipe(
    Config.withDefault(false),
    (config) => config.parse(ConfigProvider.fromEnvRecord(env)),
    Effect.catch(() =>
      Effect.logWarning(
        "Invalid T3CODE_LAUNCH_FENCE_ENFORCE setting. Enforcing the launch fence.",
      ).pipe(Effect.as(true)),
    ),
  );
  return {
    dir: nonEmpty(env.DP_FENCE_DIR) ?? NodePath.join(stateHome, "dp", "fence"),
    account: nonEmpty(env.DP_FENCE_ACCOUNT) ?? `uid-${uid ?? "unknown"}`,
    enforced,
  };
});

export const layer = Layer.effect(LaunchFence, resolveLocation.pipe(Effect.flatMap(make))).pipe(
  Layer.provide(NodeFileSystem.layer),
);
