/* oxlint-disable effecttsgo/node-builtin-import -- path arithmetic on strings the resolver hands in. */
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodePath from "node:path";

const CODEX = ProviderDriverKind.make("codex");
const VERSION_FOLDER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * A Codex package unpacked by hand as `${XDG_DATA_HOME:-~/.local/share}/codex/<version>/`: `codex
 * update` can't place it ("Could not detect the Codex installation method"). OpenAI's installer,
 * writing its link where this one is, moves it onto the standalone layout `codex update` keeps.
 */
export function withCodexDataHomePackageUpdate(
  resolver: ProviderMaintenanceCapabilitiesResolver,
  input: { readonly sharedHomePath: string; readonly homeDirectory: string },
): ProviderMaintenanceCapabilitiesResolver {
  return {
    resolve: Effect.fn("CodexDataHomePackage.resolve")(function* (context) {
      if (context === null || context.platform === "win32") {
        return yield* resolver.resolve(context);
      }
      const xdg = context.env.XDG_DATA_HOME?.trim();
      const dataHome =
        xdg && NodePath.isAbsolute(xdg)
          ? xdg
          : NodePath.join(context.env.HOME?.trim() || input.homeDirectory, ".local", "share");
      const fs = yield* FileSystem.FileSystem;
      // The command path is a real path; the data home may sit under a link (/tmp on macOS).
      const realDataHome = yield* fs.realPath(dataHome).pipe(Effect.orElseSucceed(() => dataHome));
      const packageRoot = codexPackageRoot(realDataHome, context.realCommandPath);
      if (packageRoot === null) return yield* resolver.resolve(context);

      const command = vendorCliInstallCommand(
        "codex",
        context.platform === "darwin" ? "darwin" : "linux",
      );
      const installDirectory = NodePath.dirname(context.resolvedCommandPath);
      const realInstallDirectory = yield* fs
        .realPath(installDirectory)
        .pipe(Effect.orElseSucceed(() => installDirectory));
      if (isWithin(packageRoot, realInstallDirectory)) {
        // The installer would write its link into the package's own bin folder.
        return makeManualOnlyProviderMaintenanceCapabilities({
          provider: CODEX,
          packageName: "@openai/codex",
          installPath: context.realCommandPath,
          manualCommand: command,
        });
      }
      return makeProviderMaintenanceCapabilities({
        provider: CODEX,
        packageName: "@openai/codex",
        updateExecutable: "/bin/sh",
        updateArgs: ["-c", command],
        // Shared with `codex update`, so the release channel's version is the one advertised.
        updateLockKey: "codex-native",
        platform: context.platform,
        env: {
          CODEX_HOME: input.sharedHomePath,
          CODEX_INSTALL_DIR: installDirectory,
          // Off PATH, the installer would add its folder to the user's shell profile.
          PATH: [
            installDirectory,
            ...(context.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean),
          ].join(NodePath.delimiter),
        },
      });
    }),
  };
}

function codexPackageRoot(dataHome: string, realCommandPath: string): string | null {
  const parts = NodePath.relative(NodePath.join(dataHome, "codex"), realCommandPath).split(
    NodePath.sep,
  );
  return parts.length === 3 &&
    VERSION_FOLDER.test(parts[0]!) &&
    parts[1] === "bin" &&
    parts[2] === "codex"
    ? NodePath.join(dataHome, "codex", parts[0]!)
    : null;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = NodePath.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}
