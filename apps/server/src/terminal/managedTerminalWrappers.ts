// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const emit = (event: string) => `printf '\\033]633;T3CODE_AGENT_EVENT=${event}\\007' >/dev/tty`;
const hook = (event: string) => [{ hooks: [{ type: "command", command: emit(event) }] }];

const claudeSettings = JSON.stringify({
  hooks: {
    UserPromptSubmit: hook("Start"),
    PermissionRequest: hook("PermissionRequest"),
    PostToolUse: hook("Start"),
    PostToolUseFailure: hook("Start"),
    Stop: hook("Stop"),
  },
});
const notify = JSON.stringify(["/bin/sh", "-c", emit("Stop")]);

// Only the named launchers add hooks. A noninteractive invocation or a user's own notify
// configuration must keep working, and no provider config or transcript is copied to disk.
export const writeManagedTerminalWrappers = Effect.fn("terminal.writeManagedTerminalWrappers")(
  function* (stateDir: string) {
    if ((yield* HostProcess.Platform) === "win32") return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = path.join(stateDir, "terminal-hooks");
    if (bin.includes(":")) return;
    yield* fs.makeDirectory(bin, { recursive: true, mode: 0o700 });
    for (const [name, command] of [
      ["ak-claude", `exec claude --settings ${quote(claudeSettings)} "$@"`],
      [
        "ak-codex",
        `command -v codex >/dev/null || exit 127\n${emit("Start")}\nexec codex -c ${quote("notify=" + notify)} "$@"`,
      ],
      ["ak-run", `[ "$#" -gt 0 ] || exit 2\n${emit("Start")}\ntrap ${quote(emit("Stop"))} 0\n"$@"`],
    ] as const) {
      const file = path.join(bin, name);
      yield* fs.writeFileString(file, "#!/bin/sh\n" + command + "\n", { mode: 0o700 });
      yield* fs.chmod(file, 0o700);
    }
    return bin;
  },
);
