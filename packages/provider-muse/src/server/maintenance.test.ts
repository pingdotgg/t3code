import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { compareMuseVersions, enrichMuseSnapshot, museMaintenance } from "./maintenance.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";

const windowsShim = [
  "@echo off",
  "setlocal",
  '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0.muse-launcher.ps1" %*',
  "exit /b %ERRORLEVEL%",
].join("\r\n");
// The updater checks the script structure without running it.
const windowsLauncher = `Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$launcher_url = 'https://api.meta.ai/muse-launcher.ps1'
$launcher_version = '3'
$user_agent = "muse-code/launcher-ps-$launcher_version"
function Update-Launcher {
  param([string]$Self)
}
function Update-Binary {
  param([string]$Dir)
}
function Get-ActiveBinary {
  param([string]$Dir)
  return 'muse.exe'
}
function Invoke-Main {
  $self = $PSCommandPath
  $dir = Split-Path -Parent $self
  if ($env:MUSE_SYNC_UPDATE -eq '1') {
    Update-Launcher -Self $self
    Update-Binary -Dir $dir
    $binary = Get-ActiveBinary -Dir $dir
  }
}
Invoke-Main @args
`;

const maintenanceCapabilities = {
  ...makeManualOnlyProviderMaintenanceCapabilities({
    provider: ProviderDriverKind.make("muse"),
    packageName: null,
  }),
  compareVersions: compareMuseVersions,
};
const snapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("muse"),
  driver: ProviderDriverKind.make("muse"),
  enabled: true,
  installed: true,
  version: "1.0.3",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-09-10T00:00:00.000Z",
  models: [],
  skills: [],
  slashCommands: [],
};

it.layer(NodeServices.layer)("Muse maintenance", (it) => {
  it.effect("tolerates invalid release manifests and unavailable channels", () =>
    Effect.gen(function* () {
      for (const response of [
        Response.json({ version: 12 }),
        Response.json({ version: "1.1.1" }),
        new Response("unavailable", { status: 503 }),
      ]) {
        const result = yield* enrichMuseSnapshot({
          snapshot,
          maintenanceCapabilities,
          enableProviderUpdateChecks: true,
          environment: {},
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, response)),
            ),
          ),
          Effect.provide(ProviderLatestVersions.layer),
        );
        expect(result.status).toBe("ready");
        expect(result.versionAdvisory?.status).toBe("unknown");
      }
    }),
  );

  it.effect("updates only a recognized launcher at the resolved instance path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-maintenance-" });
      const binaryPath = `${directory}/custom muse`;
      const context = {
        binaryPath,
        resolvedCommandPath: binaryPath,
        realCommandPath: binaryPath,
        platform: "linux" as const,
        env: { MUSE_CHANNEL: "muse-canary" },
      };
      yield* fs.writeFileString(
        binaryPath,
        "#!/bin/bash\n# muse-code/launcher-2\n# MUSE_SYNC_UPDATE\n",
      );
      const result = yield* museMaintenance.resolve(context);
      expect(result.update).toMatchObject({
        executable: binaryPath,
        args: ["--version"],
        lockKey: `muse:${binaryPath}`,
        env: {
          MUSE_CHANNEL: "muse-canary",
          MUSE_NO_AUTO_UPDATE: "0",
          MUSE_SYNC_UPDATE: "1",
          MUSE_UPDATE_INTERVAL_SECONDS: "0",
        },
      });
      expect(result.update?.command).toBe(
        `MUSE_CHANNEL=muse-canary MUSE_NO_AUTO_UPDATE=0 MUSE_SYNC_UPDATE=1 MUSE_UPDATE_INTERVAL_SECONDS=0 '${binaryPath}' --version`,
      );
      expect(result.compareVersions).toBe(compareMuseVersions);
      yield* fs.writeFileString(binaryPath, "standalone binary");
      expect((yield* museMaintenance.resolve(context)).update).toBeNull();
      expect((yield* museMaintenance.resolve(null)).update).toBeNull();
    }),
  );

  it.effect("resolves the same Windows update through PATH or a configured PowerShell script", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-maintenance-" });
      const installation = path.join(directory, "Muse R&D (O'Brien)");
      yield* fs.makeDirectory(installation);
      const shim = path.join(installation, "muse.cmd");
      const launcher = path.join(installation, ".muse-launcher.ps1");
      yield* fs.writeFileString(shim, windowsShim);
      yield* fs.writeFileString(launcher, windowsLauncher);
      const realLauncher = yield* fs.realPath(launcher);
      const env = {
        PATH: installation,
        PATHEXT: ".EXE;.CMD",
        SystemRoot: "C:\\Windows",
        MUSE_CHANNEL: "muse-canary",
        MUSE_NO_AUTO_UPDATE: "1",
        MUSE_AUTH_PATH: "custom credentials",
      };
      const resolve = (binaryPath: string) =>
        resolveProviderMaintenanceCapabilitiesEffect(museMaintenance, { binaryPath, env }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        );

      const fromShim = yield* resolve("muse");
      const fromScript = yield* resolve(launcher);
      expect(fromShim.update).toMatchObject({
        executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", realLauncher, "--version"],
        lockKey: `muse:${realLauncher}`,
        env: {
          ...env,
          MUSE_NO_AUTO_UPDATE: "0",
          MUSE_SYNC_UPDATE: "1",
          MUSE_UPDATE_INTERVAL_SECONDS: "0",
        },
      });
      expect(fromScript.update).toEqual(fromShim.update);
      expect(fromScript.commandPath).toBe(fromShim.commandPath);
      expect(fromShim.update?.command).toContain("Muse R&D (O''Brien)");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps standalone binaries and unrecognized Windows launchers manual-only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "muse-maintenance-" });
      const launcher = path.join(directory, ".muse-launcher.ps1");

      for (const [file, source, launcherSource] of [
        ["muse.exe", "standalone binary", windowsLauncher],
        ["muse.cmd", "@echo off\r\nmuse --version %*", windowsLauncher],
        ["muse.cmd", windowsShim, "# muse-code/launcher-ps-3\n# MUSE_SYNC_UPDATE\n"],
      ] as const) {
        const binaryPath = path.join(directory, file);
        yield* fs.writeFileString(binaryPath, source);
        yield* fs.writeFileString(launcher, launcherSource);

        const result = yield* resolveProviderMaintenanceCapabilitiesEffect(museMaintenance, {
          binaryPath,
          env: { PATHEXT: ".EXE;.CMD" },
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        expect(result.update, source).toBeNull();
      }
    }).pipe(Effect.scoped),
  );
});
