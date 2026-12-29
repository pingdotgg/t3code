import { EDITORS, type RemoteEditorLaunchInput } from "@t3tools/contracts/editor";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { buildWincSshTarget, resolveEditorCommand } from "@t3tools/shared/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const launchRemoteEditor = Effect.fn("desktop.remoteEditor.launch")(function* (
  input: RemoteEditorLaunchInput,
) {
  if (input.editor !== "winc") return false;
  const editor = EDITORS.find((candidate) => candidate.id === input.editor);
  if (editor === undefined || !("remoteLaunch" in editor) || editor.remoteLaunch !== "desktop") {
    return false;
  }
  const target = buildWincSshTarget(input);
  if (target === undefined) return false;

  const env = yield* HostProcess.Environment;
  const resolved = yield* resolveEditorCommand(editor, env);
  if (Option.isNone(resolved)) return false;
  const spawnCommand = yield* resolveSpawnCommand(
    resolved.value.command,
    [...resolved.value.baseArgs, target],
    { env },
  );
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...hostEnv } = env;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        shell: spawnCommand.shell,
        env: stripAppImageRuntimeEnv(hostEnv),
        extendEnv: false,
        detached: true,
        windowsHide: true,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.flatMap((handle) => handle.unref),
      Effect.as(true),
      Effect.scoped,
      Effect.catchCause(() => Effect.succeed(false)),
    );
});
