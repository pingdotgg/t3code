// @effect-diagnostics-next-line nodeBuiltinImport:off -- resolveCommandPaths takes a synchronous `until`, so the self-alias check cannot use FileSystem.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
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

const realPathOrNull = (filePath: string) => {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return null;
  }
};

const statIdentity = (filePath: string) => {
  try {
    const { dev, ino } = NodeFS.statSync(filePath, { bigint: true });
    return { dev, ino };
  } catch {
    return null;
  }
};

export const resolveNodeExecutable = Effect.fn("nodeRuntime.resolveNodeExecutable")(function* (
  feature: typeof NodeRuntimeFeature.Type,
  environment?: NodeJS.ProcessEnv,
) {
  const executablePath = yield* HostProcess.ExecutablePath;
  if (!(yield* HostProcess.IsExecutable)) return executablePath;

  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = environment ?? (yield* HostProcess.Environment);
  const hostInfo = statIdentity(executablePath);
  // Synchronous so the PATH walk can stop at the first real Node instead of probing every entry.
  const isHostAlias = (match: string) => {
    const nodePath = path.resolve(match);
    if (realPathOrNull(nodePath) === executablePath) return true;
    // A hardlink to the standalone binary is the app itself, not Node.
    const nodeInfo = statIdentity(nodePath);
    return (
      hostInfo !== null &&
      nodeInfo !== null &&
      hostInfo.dev === nodeInfo.dev &&
      hostInfo.ino > 0n &&
      hostInfo.ino === nodeInfo.ino
    );
  };
  const matches = yield* resolveCommandPaths(platform === "win32" ? "node.exe" : "node", {
    env: platform === "win32" ? { ...env, PATHEXT: ".EXE" } : env,
    until: (match) => !isHostAlias(match),
  });
  // The walk stops at the first non-alias, so only the last match can be Node.
  const match = matches.at(-1);
  // Launchers such as Vite+ dispatch by argv[0]; keep the node name intact.
  if (match !== undefined && !isHostAlias(match)) return path.resolve(match);
  return yield* new NodeRuntimeUnavailableError({ feature });
});
