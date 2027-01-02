// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers -- host-side automation over plain processes and files.
/**
 * Disposable T3 servers with made-up history, run from any commit on this machine. Each one sits
 * behind a small proxy that adds network delay and can play a machine that is off.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { checkout } from "./build.ts";
import { CACHE, acquireLock, exec, git, hash, log, sleep, wait } from "./system.ts";

export interface HostsOptions {
  readonly commit: string;
  readonly count: number;
  /** Threads on each machine. One of them is long. */
  readonly threads: number;
  /** Added round-trip ms per machine, in order. The last value is for all the rest. */
  readonly delays: ReadonlyArray<number>;
  /** Lets other devices on the network connect, which an iPhone needs. */
  readonly lan: boolean;
}

export interface Host {
  readonly environmentId: string;
  /** Its long thread. */
  readonly thread: string;
  /** The proxy's port, which clients use. */
  readonly port: number;
  readonly pairUrl: (origin: string) => Promise<string>;
  /** On: accepts connections and never answers, like a machine that went to sleep. */
  readonly setSilent: (silent: boolean) => void;
}

interface Seed {
  readonly directory: string;
  readonly environmentId: string;
  readonly thread: string;
}

const LONG_THREAD_TURNS = 30;

// Its input closes when this process ends, even by a crash, and the server must end with it.
const RUN_UNTIL_INPUT_CLOSES =
  'exec 3<&0; "$@" </dev/null & server=$!; (read -r _ <&3; kill "$server") & wait "$server"';

/** No agent CLI on the PATH and an empty home, so a host's config is the same on every machine. */
const hostEnv = (home: string): NodeJS.ProcessEnv => ({
  HOME: home,
  LANG: "en_US.UTF-8",
  PATH: [NodePath.dirname(NodeProcess.execPath), "/usr/bin", "/bin"].join(":"),
  TMPDIR: NodeOS.tmpdir(),
  T3CODE_TELEMETRY_ENABLED: "false",
});

async function inParallel<A, B>(
  items: ReadonlyArray<A>,
  limit: number,
  run: (item: A) => Promise<B>,
) {
  const results: B[] = [];
  const queue = [...items.entries()];
  const workers = await Promise.allSettled(
    Array.from({ length: limit }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        try {
          results[next[0]] = await run(next[1]);
        } catch (error) {
          // The others finish what they started, and take nothing new.
          queue.length = 0;
          throw error;
        }
      }
    }),
  );
  const failed = workers.find((worker) => worker.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  return results;
}

/** One machine's history, written once per server version. Paths inside it stay valid, so it never moves. */
async function seedHost(
  root: string,
  commit: string,
  threads: number,
  index: number,
): Promise<Seed> {
  const tree = await git("rev-parse", `${commit}^{tree}`);
  const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "seed.ts"));
  const id = hash(tree, source, String(threads), String(LONG_THREAD_TURNS), String(index));
  const directory = NodePath.join(CACHE, "hosts", id);
  const result = NodePath.join(directory, "seed.json");
  if (!NodeFS.existsSync(result)) {
    log(`machine ${index + 1}: writing ${threads} threads`);
    await exec(
      NodeProcess.execPath,
      ["scripts/mobile-experiment/seed.ts", directory, String(threads), String(LONG_THREAD_TURNS)],
      {
        cwd: root,
        env: hostEnv(NodeOS.tmpdir()),
        logFile: NodePath.join(CACHE, "logs", `seed-${id}.log`),
      },
    );
  }
  const seed = JSON.parse(NodeFS.readFileSync(result, "utf8")) as Omit<Seed, "directory">;
  return { ...seed, directory };
}

const listen = (server: NodeNet.Server, host: string) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve((server.address() as NodeNet.AddressInfo).port));
  });

/** Forwards bytes to `target` after `delay` ms of round trip, half of it each way. */
export async function startProxy(target: number, delay: number, address: string) {
  let silent = false;
  const sockets = new Set<NodeNet.Socket>();
  const forward = (from: NodeNet.Socket, to: NodeNet.Socket) => {
    // Timers of one length fire in the order they were set, so the bytes stay in order.
    const later = (run: () => void) => (delay === 0 ? run() : void setTimeout(run, delay / 2));
    from.on("data", (data) => later(() => to.write(data)));
    from.on("end", () => later(() => to.end()));
    from.on("error", () => to.destroy());
    from.on("close", () => later(() => to.destroy()));
  };
  const server = NodeNet.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.setNoDelay(true);
    if (silent) {
      client.on("error", () => {});
      client.resume();
      return;
    }
    const upstream = NodeNet.connect(target, "127.0.0.1").setNoDelay(true);
    forward(client, upstream);
    forward(upstream, client);
  });
  return {
    port: await listen(server, address),
    setSilent: (next: boolean) => {
      silent = next;
      for (const socket of sockets) socket.destroy();
    },
    stop: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

async function freePort(): Promise<number> {
  const server = NodeNet.createServer();
  const port = await listen(server, "127.0.0.1");
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function startHosts(options: HostsOptions) {
  const { commit, count, threads, delays, lan } = options;
  const root = await checkout(commit);
  const release = await acquireLock("seed", `pid ${NodeProcess.pid}`);
  const indexes = Array.from({ length: count }, (_, index) => index);
  let seeds: Seed[];
  try {
    NodeFS.mkdirSync(NodePath.join(root, "scripts/mobile-experiment"), { recursive: true });
    NodeFS.copyFileSync(
      NodePath.join(import.meta.dirname, "seed.ts"),
      NodePath.join(root, "scripts/mobile-experiment/seed.ts"),
    );
    seeds = await inParallel(indexes, 4, (index) => seedHost(root, commit, threads, index));
  } finally {
    release();
  }

  const running = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hosts-"));
  const stops: Array<() => void> = [];
  const exits: Array<Promise<void>> = [];
  const stop = async () => {
    for (const run of stops) run();
    // They write until they end, so their data goes last.
    await Promise.race([Promise.all(exits), sleep(10_000)]);
    NodeFS.rmSync(running, { recursive: true, force: true, maxRetries: 5 });
  };
  const start = async (
    { directory, environmentId, thread }: Seed,
    index: number,
  ): Promise<Host> => {
    // A copy, so every experiment starts from the same history.
    const baseDir = NodePath.join(running, String(index + 1));
    NodeFS.cpSync(NodePath.join(directory, "userdata"), NodePath.join(baseDir, "userdata"), {
      recursive: true,
    });
    const env = hostEnv(NodePath.join(directory, "home"));
    const port = await freePort();
    const output = NodeFS.openSync(NodePath.join(baseDir, "server.log"), "w");
    const server = NodeChildProcess.spawn(
      "/bin/sh",
      [
        "-c",
        RUN_UNTIL_INPUT_CLOSES,
        "sh",
        NodeProcess.execPath,
        "apps/server/src/bin.ts",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--base-dir",
        baseDir,
        "--no-browser",
        "--log-level",
        "warn",
      ],
      { cwd: root, env, stdio: ["pipe", output, output] },
    );
    NodeFS.closeSync(output);
    stops.push(() => server.stdin?.end());
    exits.push(new Promise((resolve) => server.once("close", () => resolve())));
    for (let attempt = 0; ; attempt++) {
      const status = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`).then(
        (response) => response.status,
        () => 0,
      );
      if (status === 200) break;
      if (server.exitCode !== null || attempt > 240)
        throw new Error(
          `Machine ${index + 1} did not start:\n${NodeFS.readFileSync(NodePath.join(baseDir, "server.log"), "utf8").slice(-2_000)}`,
        );
      await wait(500);
    }
    const proxy = await startProxy(
      port,
      delays[Math.min(index, delays.length - 1)] ?? 0,
      lan ? "::" : "127.0.0.1",
    );
    stops.push(proxy.stop);
    return {
      environmentId,
      thread,
      port: proxy.port,
      setSilent: proxy.setSilent,
      pairUrl: async (origin) => {
        const stdout = await exec(
          NodeProcess.execPath,
          [
            "apps/server/src/bin.ts",
            "auth",
            "pairing",
            "create",
            "--base-dir",
            baseDir,
            "--base-url",
            origin,
            "--ttl",
            "15m",
            "--json",
          ],
          { cwd: root, env },
        );
        const { pairUrl } = JSON.parse(
          stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1),
        ) as { readonly pairUrl?: string };
        if (pairUrl === undefined) throw new Error("The host returned no pairing link.");
        return pairUrl;
      },
    };
  };
  try {
    const hosts = await inParallel([...seeds.entries()], 5, ([index, seed]) => start(seed, index));
    log(`${count} machines running (${commit.slice(0, 9)})`);
    return { hosts, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
