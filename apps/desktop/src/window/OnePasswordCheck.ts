// oxlint-disable-next-line effecttsgo/node-builtin-import -- This native diagnostic must discard every child stream, including account information.
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

const candidates = ["/opt/homebrew/bin/op", "/usr/local/bin/op"];
const requirement =
  'anchor apple generic and identifier "com.1password.op" and certificate leaf[subject.OU] = "2BUA8C4S2C"';

function runQuietly(
  executable: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(executable, args, {
      signal,
      shell: false,
      stdio: "ignore",
      cwd: NodeOS.homedir(),
      timeout: 90_000,
      env: {
        HOME: NodeOS.homedir(),
        PATH: "/usr/bin:/bin",
        OP_BIOMETRIC_UNLOCK_ENABLED: "true",
      },
    });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

// The native menu enables local checks. Neither the renderer nor a remote
// host can choose an executable, supply arguments, or see account information.
export async function checkOnePassword(run = runQuietly, signal?: AbortSignal) {
  for (const cli of candidates) {
    if (signal?.aborted) return "incomplete";
    if (!(await run("/usr/bin/codesign", ["--verify", "-R=" + requirement, cli], signal))) continue;
    if (signal?.aborted || !(await run(cli, ["signin"], signal)) || signal?.aborted)
      return "incomplete";
    return (await run(cli, ["whoami"], signal)) ? "connected" : "incomplete";
  }
  return "missing";
}

// Consent is local to one Mac and one app lifetime. A check never reads an item,
// fills a request, or sends a CLI result to the server.
export function makeRequestChecks(
  start = (signal: AbortSignal) => checkOnePassword(runQuietly, signal),
) {
  let enabled = false;
  let current: { request: string; controller: AbortController } | undefined;
  const seen = new Set<string>();
  function stop() {
    const previous = current;
    current = undefined;
    previous?.controller.abort();
  }
  return {
    get enabled() {
      return enabled;
    },
    enable(value: boolean) {
      enabled = value;
      if (!value) stop();
    },
    observe(request: string, pending: boolean) {
      if (!pending) {
        if (current?.request === request) stop();
        return;
      }
      if (!enabled || current || seen.has(request)) return;
      if (seen.size >= 128) seen.delete(seen.values().next().value!);
      seen.add(request);
      const controller = new AbortController();
      current = { request, controller };
      void start(controller.signal)
        .catch(() => {})
        .finally(() => {
          if (current?.controller === controller) current = undefined;
        });
    },
  };
}
export const requestChecks = makeRequestChecks();
