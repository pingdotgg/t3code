// oxlint-disable-next-line effecttsgo/node-builtin-import -- Paths here belong to the Windows host, not to this Linux process.
import * as NodePath from "node:path";

import { DesktopAppActivationRequest } from "@t3tools/contracts";
import { resolveDesktopAppControlAddress } from "@t3tools/shared/desktopAppControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";

const HOME_LOOKUP_TIMEOUT = Duration.seconds(10);
/** The app answers within 15 seconds; the rest covers PowerShell's start and the pipe lookups. */
const REQUEST_TIMEOUT = Duration.seconds(25);
const PIPE_CONNECT_TIMEOUT_MS = 500;

const decodeWindowsHome = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ userProfile: Schema.String, t3Home: Schema.NullOr(Schema.String) }),
  ),
);

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(DesktopAppActivationRequest));

export class WindowsPowerShellExitError extends Schema.TaggedError<WindowsPowerShellExitError>()(
  "WindowsPowerShellExitError",
  { exitCode: Schema.NullOr(Schema.Number), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Windows PowerShell exited with code ${this.exitCode}.`;
  }
}

const runPowerShell = Effect.fn("windowsDesktopApp.runPowerShell")(function* (
  script: string,
  timeout: Duration.Duration,
) {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const command = yield* toHostDrivePath(windowsPowerShellPath(yield* HostProcess.Environment));
  const preamble = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$utf8 = New-Object Text.UTF8Encoding $false",
    "[Console]::OutputEncoding = $utf8",
  ];
  const result = yield* processRunner.run({
    command,
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from([...preamble, script].join("\n"), "utf16le").toString("base64"),
    ],
    timeout,
  });
  if (result.code !== 0) {
    return yield* new WindowsPowerShellExitError({ exitCode: result.code, cause: result.stderr });
  }
  return result.stdout.trim();
});

/**
 * The pipes a desktop app on the Windows host may listen on. Their names hash the app's Windows
 * state directory, which this distro's own home and T3CODE_HOME say nothing about.
 */
export const resolvePipes = Effect.fn("windowsDesktopApp.resolvePipes")(function* () {
  const home = yield* runPowerShell(
    "@{ userProfile = $env:USERPROFILE; t3Home = $env:T3CODE_HOME } | ConvertTo-Json -Compress",
    HOME_LOOKUP_TIMEOUT,
  ).pipe(Effect.flatMap(decodeWindowsHome));
  const path = NodePath.win32;
  const t3Home = home.t3Home?.trim();
  const baseDir = t3Home || path.join(home.userProfile, ".t3");
  return (t3Home ? ["userdata"] : ["userdata", "dev"]).map(
    (stateSubdirectory) =>
      resolveDesktopAppControlAddress({
        stateDir: path.resolve(path.join(baseDir, stateSubdirectory)),
        platform: "win32",
        tempDir: "",
        userId: undefined,
        joinPath: path.join,
      }).address,
  );
});

/** Returns the reply line of the first app that listens, or an empty string when none does. */
export const send = Effect.fn("windowsDesktopApp.send")(function* (
  pipes: ReadonlyArray<string>,
  request: DesktopAppActivationRequest,
) {
  const names = pipes.map((pipe) => `'${NodePath.win32.basename(pipe)}'`).join(", ");
  const line = Buffer.from(`${yield* encodeRequest(request)}\n`, "utf8").toString("base64");
  return yield* runPowerShell(
    [
      `$request = [Convert]::FromBase64String('${line}')`,
      `foreach ($name in @(${names})) {`,
      "  $pipe = New-Object IO.Pipes.NamedPipeClientStream '.', $name, 'InOut'",
      `  try { $pipe.Connect(${PIPE_CONNECT_TIMEOUT_MS}) } catch [TimeoutException] { continue }`,
      "  $pipe.Write($request, 0, $request.Length)",
      "  $pipe.Flush()",
      "  [Console]::Out.WriteLine((New-Object IO.StreamReader $pipe, $utf8).ReadLine())",
      "  break",
      "}",
    ].join("\n"),
    REQUEST_TIMEOUT,
  );
});
