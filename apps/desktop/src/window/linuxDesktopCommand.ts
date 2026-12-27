// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

// oxlint-disable-next-line effecttsgo/node-builtin-import -- The desktop reads local compositor settings through their native CLI tools.
import * as NodeChildProcess from "node:child_process";

export function runDesktopCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) {
  return new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      args,
      { env, encoding: "utf8", timeout: 750, maxBuffer: 64 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}
