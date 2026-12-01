/** Tandem steps of scripts/build-desktop-artifact.ts: the macOS local-domain listener and self-signing. */
import * as NodeURL from "node:url";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess } from "effect/process";

const LOCAL_DOMAIN_LISTENER_BINARY_NAME = "t3-local-domain-listener";

export const LOCAL_DOMAIN_LISTENER_EXTRA_RESOURCE = {
  from: "apps/desktop/prod-resources/local-domain-listener",
  to: "local-domain-listener",
} as const;

type BuildArch = "arm64" | "x64" | "universal";

/** build-desktop-artifact.ts passes its `runCommand` in; importing that module here would be a cycle. */
type RunCommand<E, R> = (
  command: ChildProcess.Command,
  options: { readonly label: string; readonly verbose: boolean },
) => Effect.Effect<void, E, R>;

function resolveLocalDomainListenerSwiftTargets(
  arch: BuildArch,
): ReadonlyArray<{ readonly arch: "arm64" | "x64"; readonly triple: string }> {
  if (arch === "universal") {
    return [
      { arch: "arm64", triple: "arm64-apple-macosx11.0" },
      { arch: "x64", triple: "x86_64-apple-macosx11.0" },
    ];
  }
  return [
    {
      arch,
      triple: arch === "arm64" ? "arm64-apple-macosx11.0" : "x86_64-apple-macosx11.0",
    },
  ];
}

export const stageLocalDomainListener = Effect.fn("stageLocalDomainListener")(function* <E, R>(
  options: { readonly platform: string; readonly arch: BuildArch; readonly verbose: boolean },
  repoRoot: string,
  stageResourcesDir: string,
  runCommand: RunCommand<E, R>,
) {
  if (options.platform !== "mac") return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourcePath = path.join(repoRoot, "native/local-domain-listener/LocalDomainListener.swift");
  const destinationDirectory = path.join(stageResourcesDir, "local-domain-listener");
  const destinationPath = path.join(destinationDirectory, LOCAL_DOMAIN_LISTENER_BINARY_NAME);
  const targets = resolveLocalDomainListenerSwiftTargets(options.arch);
  const builtBinaries: string[] = [];

  yield* fs.remove(destinationDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
  yield* fs.makeDirectory(destinationDirectory, { recursive: true });

  for (const target of targets) {
    const binaryPath = path.join(
      destinationDirectory,
      `.${LOCAL_DOMAIN_LISTENER_BINARY_NAME}-${target.arch}`,
    );
    yield* runCommand(
      ChildProcess.make("xcrun", [
        "--sdk",
        "macosx",
        "swiftc",
        "-O",
        "-target",
        target.triple,
        sourcePath,
        "-o",
        binaryPath,
      ]),
      {
        label: `swiftc local domain listener (${target.arch})`,
        verbose: options.verbose,
      },
    );
    builtBinaries.push(binaryPath);
  }

  if (builtBinaries.length === 1) {
    yield* fs.copyFile(builtBinaries[0]!, destinationPath);
  } else {
    yield* runCommand(
      ChildProcess.make("lipo", ["-create", ...builtBinaries, "-output", destinationPath]),
      { label: "lipo local domain listener universal binary", verbose: options.verbose },
    );
  }

  yield* Effect.forEach(builtBinaries, (binaryPath) => fs.remove(binaryPath, { force: true }));
  yield* fs.chmod(destinationPath, 0o755);
});

/**
 * Signs unsigned macOS builds with a stable self-signed identity, so Squirrel.Mac accepts
 * updates (it rejects ad hoc signatures, which change every build). That signature replaces
 * the ad hoc one the fuse flip would void, so the fuse reset is skipped.
 */
export const applyMacSelfSignIdentity = Effect.fn("applyMacSelfSignIdentity")(function* (
  buildConfig: Record<string, unknown>,
  platform: string,
  signed: boolean,
) {
  if (platform !== "mac" || signed) return;
  const identity = yield* Config.String("TANDEM_MAC_SIGN_IDENTITY").pipe(Config.option);
  if (Option.isNone(identity)) return;
  buildConfig.electronFuses = {
    ...(buildConfig.electronFuses as Record<string, unknown>),
    resetAdHocDarwinSignature: false,
  };
  buildConfig.mac = {
    identity: identity.value,
    entitlements: NodeURL.fileURLToPath(new URL("./entitlements.mac.plist", import.meta.url)),
    ...(buildConfig.mac as Record<string, unknown>),
  };
});
