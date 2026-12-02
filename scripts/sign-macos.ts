import { sign as signApplication, type SignOptions } from "@electron/osx-sign";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hostBundlePath, signAndSealMacClosures } from "./computerUseManifest.ts";
import { compileComputerUseHost, runMacTool } from "./mac-after-pack.ts";

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

const readSignedTeam = Effect.fn("MacSigning.readSignedTeam")(function* (file: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(
    ChildProcess.make("/usr/bin/codesign", ["--display", "--verbose=4", file], {
      extendEnv: true,
      stderr: "pipe",
    }),
    { includeStderr: true },
  );
});

export default async function sign(options: SignOptions): Promise<void> {
  const { identity } = options;
  if (!identity || identity === "-") throw new Error("Expected a Developer ID signing identity");
  const contents = `${options.app}/Contents`;
  const host = `${contents}/${hostBundlePath}`;
  const runtime = `${contents}/Resources/runtime/node`;
  const sidecar = `${contents}/Resources/node-sidecar`;
  const hasHost = await run(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(host)));
  const codesign = (file: string, args: string[] = []) =>
    run(
      runMacTool("/usr/bin/codesign", [
        "--force",
        "--sign",
        identity,
        "--timestamp",
        "--options",
        "runtime",
        ...(options.keychain ? ["--keychain", options.keychain] : []),
        ...args,
        file,
      ]),
    );
  const originalIgnore = options.ignore;
  const sealed = [host, runtime, sidecar];
  await signAndSealMacClosures({
    contents,
    hasHost,
    signInner: async (file, isRuntime) => {
      await codesign(
        file,
        isRuntime
          ? ["--entitlements", `${import.meta.dirname}/entitlements.mac-node.plist`]
          : file.endsWith(".node") || file.endsWith(".dylib")
            ? ["--entitlements", `${import.meta.dirname}/entitlements.mac-native.plist`]
            : [],
      );
      if (isRuntime && hasHost) {
        const signature = await run(readSignedTeam(file));
        const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(signature)?.[1];
        if (!team) throw new Error("Could not determine Team ID from signed Node runtime");
        await run(compileComputerUseHost(host, team));
      }
    },
    signHost: (file) => codesign(file),
    signOuter: () =>
      signApplication({
        ...options,
        ignore: (file) =>
          sealed.some((prefix) => file === prefix || file.startsWith(`${prefix}/`)) ||
          (typeof originalIgnore === "function"
            ? originalIgnore(file)
            : (Array.isArray(originalIgnore)
                ? originalIgnore
                : originalIgnore
                  ? [originalIgnore]
                  : []
              ).some((pattern) => file.match(pattern) !== null)),
        optionsForFile: (file, context) => {
          const inherited = options.optionsForFile?.(file, context) ?? {};
          if (file.endsWith(".node") || file.endsWith(".dylib")) {
            return {
              ...inherited,
              entitlements: `${import.meta.dirname}/entitlements.mac-native.plist`,
              hardenedRuntime: true,
            };
          }
          return inherited;
        },
        batchCodesignCalls: true,
      }),
  });
  await run(runMacTool("/usr/bin/codesign", ["--verify", "--deep", "--strict", options.app]));
}
