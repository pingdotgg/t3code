import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as HostProcess from "./HostProcess.ts";
import { resolveCommandPaths } from "./shell.ts";

const NodeRuntimeFeature = Schema.Literals([
  "Local device support",
  "Device automation",
  "Antigravity",
  "Antigravity sign-in",
]);

export const nodeRuntimeUnavailableMessage = (feature: typeof NodeRuntimeFeature.Type): string =>
  `${feature} requires Node.js. Install Node.js and make sure node is on PATH, then retry.`;

export class NodeRuntimeUnavailableError extends Schema.TaggedError<NodeRuntimeUnavailableError>()(
  "NodeRuntimeUnavailableError",
  { feature: NodeRuntimeFeature, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return nodeRuntimeUnavailableMessage(this.feature);
  }
}

export interface SelfInvocation {
  readonly command: string;
  /** Absolute script entrypoint; undefined for packaged binaries, which dispatch subcommands from argv[2]. */
  readonly entrypoint: string | undefined;
}

/** Packaged binaries repeat the binary at argv[1]; callers must not assemble execPath/argv[1] themselves. */
export const resolveSelfInvocation = Effect.fn("nodeRuntime.resolveSelfInvocation")(function* () {
  const command = yield* HostProcess.ExecutablePath;
  if (yield* HostProcess.IsExecutable)
    return { command, entrypoint: undefined } satisfies SelfInvocation;
  const path = yield* Path.Path;
  const entry = (yield* HostProcess.Arguments)[1];
  // Children spawn from their own working directory, so the script path must be absolute.
  return {
    command,
    entrypoint: entry === undefined ? undefined : path.resolve(entry),
  } satisfies SelfInvocation;
});

export const selfInvocationArgs = (
  invocation: SelfInvocation,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  invocation.entrypoint === undefined ? args : [invocation.entrypoint, ...args];

/** A packaged sibling executable keeps the same argv contract but skips the host CLI bootstrap. */
export const resolvePackagedSiblingInvocation = Effect.fn(
  "nodeRuntime.resolvePackagedSiblingInvocation",
)(function* (name: string) {
  const invocation = yield* resolveSelfInvocation();
  if (invocation.entrypoint !== undefined) return invocation;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const sibling = path.join(path.dirname(invocation.command), name);
  const exists = yield* fs.exists(sibling).pipe(Effect.orElseSucceed(() => false));
  return exists
    ? ({ command: sibling, entrypoint: undefined } satisfies SelfInvocation)
    : invocation;
});

export const resolveNodeExecutable = Effect.fn("nodeRuntime.resolveNodeExecutable")(function* (
  feature: typeof NodeRuntimeFeature.Type,
  environment?: NodeJS.ProcessEnv,
) {
  const executablePath = yield* HostProcess.ExecutablePath;
  if (!(yield* HostProcess.IsExecutable)) return executablePath;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = environment ?? (yield* HostProcess.Environment);
  const matches = yield* resolveCommandPaths(platform === "win32" ? "node.exe" : "node", {
    env: platform === "win32" ? { ...env, PATHEXT: ".EXE" } : env,
    until: () => false,
  });
  const hostInfo = yield* fs.stat(executablePath).pipe(Effect.option);
  for (const match of matches) {
    const nodePath = path.resolve(match);
    const resolvedPath = yield* fs
      .realPath(nodePath)
      .pipe(Effect.mapError((cause) => new NodeRuntimeUnavailableError({ feature, cause })));
    if (resolvedPath === executablePath) continue;
    // A hardlink to the standalone binary is the app itself, not Node.
    const nodeInfo = yield* fs.stat(nodePath).pipe(Effect.option);
    if (
      Option.isSome(hostInfo) &&
      Option.isSome(nodeInfo) &&
      hostInfo.value.dev === nodeInfo.value.dev &&
      Option.isSome(hostInfo.value.ino) &&
      Option.isSome(nodeInfo.value.ino) &&
      hostInfo.value.ino.value > 0n &&
      hostInfo.value.ino.value === nodeInfo.value.ino.value
    ) {
      continue;
    }
    // Launchers such as Vite+ dispatch by argv[0]; keep the node name intact.
    return nodePath;
  }
  return yield* new NodeRuntimeUnavailableError({ feature });
});
