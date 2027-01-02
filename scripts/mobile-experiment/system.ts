// oxlint-disable effecttsgo/node-builtin-import -- host-side automation over plain processes and files.
/** Processes, the shared cache folder and the lock that gives one run a phone at a time. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";

export const REPO = NodePath.resolve(import.meta.dirname, "../..");
/** Checkouts, builds, seeded hosts and locks, shared by every worktree on this machine. */
export const CACHE = NodePath.resolve(
  NodeProcess.env.T3_EXPERIMENT_CACHE ?? NodePath.join(NodeOS.homedir(), ".cache/t3-experiment"),
);

export const log = (message: string) => void NodeProcess.stderr.write(`${message}\n`);
/** Rejects when the user stops the command. */
export const interrupt = Promise.withResolvers<never>();
interrupt.promise.catch(() => {});
export const wait = (ms: number) => Promise.race([sleep(ms), interrupt.promise]);
/** For putting things back, which goes on after the user stopped the command. */
export const sleep = (ms: number): Promise<void> => NodeTimersPromises.setTimeout(ms);

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Sends output here instead of returning it. A failure quotes its errors. */
  readonly logFile?: string;
  readonly timeoutMs?: number;
}

/** Runs a command and returns its stdout. Throws with the command's own words when it fails. */
export async function exec(
  program: string,
  args: ReadonlyArray<string>,
  options: ExecOptions = {},
) {
  const { logFile, timeoutMs = logFile === undefined ? 120_000 : 3_600_000 } = options;
  const output: string[] = [];
  const errors: string[] = [];
  const code = await new Promise<number | string>((resolve) => {
    const child = NodeChildProcess.spawn(program, args, {
      cwd: options.cwd,
      env: options.env ?? NodeProcess.env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    child.stdout.setEncoding("utf8").on("data", (text: string) => output.push(text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => errors.push(text));
    child.on("error", (error) => resolve(error.message));
    child.on("close", (status, signal) => resolve(status ?? `${signal}`));
  });
  const stdout = output.join("");
  const all = `${stdout}\n${errors.join("")}`.trim();
  if (logFile !== undefined) {
    NodeFS.mkdirSync(NodePath.dirname(logFile), { recursive: true });
    NodeFS.writeFileSync(logFile, all);
  }
  if (code === 0) return stdout;
  const lines = all.split("\n");
  const relevant = lines.filter((line) => /\berror:|^e: |FAILURE:|What went wrong/iu.test(line));
  throw new Error(
    [
      `${NodePath.basename(program)} ${args.slice(0, 5).join(" ")} failed (${code}).`,
      ...(relevant.length > 0 ? relevant.slice(0, 12) : lines.slice(-20)),
      ...(logFile === undefined ? [] : [`Full log: ${logFile}`]),
    ].join("\n"),
  );
}

export const git = async (...args: string[]) => (await exec("git", args, { cwd: REPO })).trim();

export const hash = (...parts: ReadonlyArray<string | Uint8Array>) => {
  const digest = NodeCrypto.createHash("sha256");
  for (const part of parts) digest.update(part).update("\0");
  return digest.digest("hex").slice(0, 16);
};

/** One hash for every file under `directory`, by its path and content. */
export function hashFolder(directory: string, skip: (path: string) => boolean = () => false) {
  const files = NodeFS.existsSync(directory)
    ? NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => NodePath.relative(directory, NodePath.join(entry.parentPath, entry.name)))
        .filter((path) => !skip(path))
        .toSorted()
    : [];
  return hash(
    ...files.flatMap((path) => [path, NodeFS.readFileSync(NodePath.join(directory, path))]),
  );
}

/** Builds `directory` once. A build that fails or stops leaves nothing that looks complete. */
export async function cached(
  directory: string,
  what: string,
  make: (directory: string) => Promise<void>,
) {
  if (NodeFS.existsSync(directory)) {
    log(`${what}: cached`);
    return directory;
  }
  log(`${what}: building`);
  const startedAt = performance.now();
  const partial = `${directory}.partial`;
  NodeFS.rmSync(partial, { recursive: true, force: true });
  NodeFS.mkdirSync(partial, { recursive: true });
  await make(partial);
  NodeFS.renameSync(partial, directory);
  log(`${what}: built in ${Math.round((performance.now() - startedAt) / 1000)} s`);
  return directory;
}

/**
 * Waits for its turn with `name`, then holds it until `release` or until this process ends. SQLite
 * drops the lock with the process, so a crashed run never blocks a phone.
 */
export async function acquireLock(name: string, owner: string): Promise<() => void> {
  const directory = NodePath.join(CACHE, "locks");
  NodeFS.mkdirSync(directory, { recursive: true });
  const file = NodePath.join(directory, `${name.replace(/[^\w.-]/gu, "_")}.sqlite`);
  const ownerFile = `${file}.owner`;
  for (let attempt = 0; ; attempt++) {
    const database = new NodeSqlite.DatabaseSync(file);
    try {
      database.exec("BEGIN EXCLUSIVE");
      NodeFS.writeFileSync(ownerFile, owner);
      return () => {
        NodeFS.rmSync(ownerFile, { force: true });
        database.close();
      };
    } catch (error) {
      database.close();
      if (!(error instanceof Error && /locked|busy/iu.test(error.message))) throw error;
    }
    if (attempt === 0) {
      let holder = "another run";
      try {
        holder = NodeFS.readFileSync(ownerFile, "utf8") || holder;
      } catch {
        // It can be released right now.
      }
      log(`Waiting for ${name}. In use by ${holder}.`);
    }
    await wait(2_000);
  }
}
