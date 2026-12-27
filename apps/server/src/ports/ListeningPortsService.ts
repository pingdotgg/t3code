// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type KillPortInput,
  type ListListeningPortsInput,
  type ListeningPortEntry,
  ListeningPortsError,
} from "@t3tools/contracts/listeningPorts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LSOF_LOCAL_HOST_TOKENS } from "@t3tools/shared/preview";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { queryWindowsTcpListeners } from "../process/windowsTcpListeners.ts";
import { ProcessRunner } from "../processRunner.ts";
import { TerminalManager, windowsProcessTableSnapshot } from "../terminal/Manager.ts";

type Socket = Pick<ListeningPortEntry, "host" | "port" | "pid" | "processName">;
type ProcessInfo = { ppid: number; commandLine: string; startedAt: string | null };

function socket(endpoint: string, pid: number, processName: string): Socket[] {
  const split = endpoint.lastIndexOf(":");
  const host = endpoint.slice(0, split);
  const port = Number(endpoint.slice(split + 1));
  if (
    !LSOF_LOCAL_HOST_TOKENS.has(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isSafeInteger(pid) ||
    pid < 1
  )
    return [];
  return [
    { host, port, pid, processName: processName === "node-MainThread" ? "node" : processName },
  ];
}

export function parseLinuxListeners(raw: string) {
  return raw.split("\n").flatMap((line) => {
    const endpoint = /^\s*LISTEN\s+\d+\s+\d+\s+(\S+)/.exec(line)?.[1];
    if (!endpoint) return [];
    return [...line.matchAll(/\("([^"]+)",pid=(\d+),/g)].flatMap((match) =>
      socket(endpoint, Number(match[2]), match[1]!),
    );
  });
}

export function parseMacListeners(raw: string) {
  let pid = 0;
  let name = "";
  return raw.split("\n").flatMap((line) => {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      name = "";
    }
    if (line.startsWith("c")) name = line.slice(1);
    return line.startsWith("n") && name ? socket(line.slice(1).split(" ")[0]!, pid, name) : [];
  });
}

export function ancestors(pid: number, table: ReadonlyMap<number, { ppid: number }>) {
  const seen = new Set<number>();
  while (pid > 0 && !seen.has(pid)) {
    seen.add(pid);
    pid = table.get(pid)?.ppid ?? 0;
  }
  return seen;
}

export function protectedPids(pid: number, table: ReadonlyMap<number, { ppid: number }>) {
  const protectedSet = ancestors(pid, table);
  protectedSet.add(1);
  return protectedSet;
}

export function closestRoot<T>(
  cwd: string | null,
  roots: readonly T[],
  pathOf: (item: T) => string,
) {
  if (!cwd) return null;
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(cwd);
  const normalize = (value: string) =>
    windows ? value.replaceAll("\\", "/").toLowerCase() : value;
  const directory = normalize(cwd);
  let best: T | null = null;
  for (const item of roots) {
    const root = normalize(pathOf(item));
    if (
      (directory === root || directory.startsWith(root.endsWith("/") ? root : root + "/")) &&
      (!best || root.length > pathOf(best).length)
    )
      best = item;
  }
  return best;
}

const devProcess =
  /^(?:node(?:js)?|deno|bun|ruby|rails|puma|python[\d.]*|flask|uvicorn|gunicorn|php|cargo|next-server.*|vite|java|dotnet|go|webpack.*|http-server|parcel|rustc|air|mix|beam.smp|hugo)(?:\.exe)?$/i;
const isPortsError = Schema.is(ListeningPortsError);
const unavailable = () =>
  new ListeningPortsError({ message: "Could not inspect listening ports." });
const stale = () =>
  new ListeningPortsError({ message: "This process is protected or no longer owns the port." });

export class ListeningPortsService extends Context.Service<
  ListeningPortsService,
  {
    readonly list: (
      input: ListListeningPortsInput,
    ) => Effect.Effect<readonly ListeningPortEntry[], ListeningPortsError>;
    readonly killPort: (input: KillPortInput) => Effect.Effect<void, ListeningPortsError>;
  }
>()("t3/ports/ListeningPortsService") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const terminals = yield* TerminalManager;
  const projects = yield* ProjectStoreV2;
  const threads = yield* ProjectionStoreV2;

  const run = Effect.fn("ListeningPortsService.run")(function* (command: string, args: string[]) {
    // Node's high file descriptor limit otherwise makes macOS lsof close millions of unused fds.
    const useLsof = command === "lsof";
    const result = yield* runner.run({
      command: useLsof ? "/bin/sh" : command,
      args: useLsof ? ["-c", 'ulimit -n 256 2>/dev/null; exec lsof "$@"', "lsof", ...args] : args,
      timeout: "2 seconds",
      maxOutputBytes: 8 * 1024 * 1024,
      env: { ...env, LC_ALL: "C" },
    });
    if (result.code !== 0 && !(command === "lsof" && result.code === 1 && !result.stderr))
      return yield* unavailable();
    return result.stdout;
  });

  const processes = Effect.fn("ListeningPortsService.processes")(function* () {
    const table = new Map<number, ProcessInfo>();
    if (platform === "win32") {
      const rows = yield* windowsProcessTableSnapshot("1500 millis").pipe(
        Effect.provideService(ProcessRunner, runner),
        Effect.orElseSucceed(() => null),
      );
      if (rows) {
        for (const [ppid, children] of rows.childrenByParent)
          for (const pid of children)
            table.set(pid, { ppid, commandLine: rows.commandById.get(pid) ?? "", startedAt: null });
      } else {
        // tasklist lacks ancestry. Keep discovery available but fail closed when signaling.
        const names = yield* run(windowsSystem32Path(env, "tasklist.exe"), ["/FO", "CSV", "/NH"]);
        for (const match of names.matchAll(/^"([^"]+)","(\d+)"/gm))
          table.set(Number(match[2]), { ppid: 0, commandLine: match[1]!, startedAt: null });
      }
    } else {
      // comm omits arguments, which may contain credentials.
      const text = yield* run("ps", ["-axo", "pid=,ppid=,lstart=,comm="]);
      for (const match of text.matchAll(/^[ \t]*(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/gm)) {
        const time = Date.parse(match[3]!);
        table.set(Number(match[1]), {
          ppid: Number(match[2]),
          commandLine: match[4]!,
          startedAt: Number.isFinite(time) ? DateTime.formatIso(DateTime.makeUnsafe(time)) : null,
        });
      }
    }
    return table;
  });

  const sockets = Effect.fn("ListeningPortsService.sockets")(function* (
    table: ReadonlyMap<number, ProcessInfo>,
  ) {
    if (platform === "win32") {
      const rows = yield* queryWindowsTcpListeners(runner, windowsSystem32Path(env, "netstat.exe"));
      if (!rows) return yield* unavailable();
      return rows.flatMap(({ port, pid }) =>
        pid
          ? [{ port, pid, host: "localhost", processName: table.get(pid)?.commandLine ?? "" }]
          : [],
      );
    }
    if (platform === "linux") {
      const raw = yield* run("ss", ["-H", "-ltnp"]).pipe(Effect.orElseSucceed(() => null));
      if (raw !== null) return parseLinuxListeners(raw);
    }
    return parseMacListeners(yield* run("lsof", ["-iTCP", "-sTCP:LISTEN", "-nP", "-F", "pcn"]));
  });

  const scan = Effect.fn("ListeningPortsService.scan")(
    function* (input: ListListeningPortsInput, target?: KillPortInput) {
      const [table, sessions, roots, trees] = yield* Effect.all(
        [
          processes(),
          terminals.listMetadata,
          projects.listShells(),
          threads.getThreadWorktreePaths(),
        ],
        { concurrency: 4 },
      );
      const protectedSet = protectedPids(process.pid, table);
      if (
        target &&
        (protectedSet.has(target.pid) ||
          !table.get(process.pid)?.ppid ||
          !protectedSet.has(process.ppid))
      )
        return yield* stale();
      const listeners = yield* sockets(table);
      const unique = new Map<string, Socket>();
      for (const item of listeners) {
        if (item.port === config.port || protectedSet.has(item.pid) || !table.has(item.pid))
          continue;
        if (target && (item.port !== target.port || item.pid !== target.pid)) continue;
        unique.set(`${item.port}:${item.pid}`, item);
      }
      const macDirectories = new Map<number, string>();
      if (platform === "darwin" && unique.size) {
        const ids = [...new Set([...unique.values()].map((entry) => entry.pid))];
        const raw = yield* run("lsof", ["-a", "-p", ids.join(","), "-d", "cwd", "-Fpn"]).pipe(
          Effect.orElseSucceed(() => ""),
        );
        for (const match of raw.matchAll(/^p(\d+)\nn(.+)$/gm))
          macDirectories.set(Number(match[1]), match[2]!);
      }
      const active = sessions.filter((s) => s.pid !== null && s.status === "running");
      const entries = yield* Effect.forEach(
        [...unique.values()],
        Effect.fnUntraced(function* (item) {
          const { pid, port } = item;
          const info = table.get(pid)!;
          const lineage = ancestors(pid, table);
          const terminal = active.find((s) => s.pid !== null && lineage.has(s.pid));
          const cwd =
            (platform === "linux"
              ? yield* fs.readLink(`/proc/${pid}/cwd`).pipe(Effect.orElseSucceed(() => null))
              : macDirectories.get(pid)) ??
            terminal?.cwd ??
            null;
          const tree = closestRoot(cwd, trees, (t) => t.worktreePath);
          const project = closestRoot(cwd, roots, (p) => p.workspaceRoot);
          const processName = path.basename(item.processName);
          if (!terminal && !tree && !project && (port < 1024 || !devProcess.test(processName)))
            return null;
          const threadId = terminal ? ThreadId.make(terminal.threadId) : (tree?.threadId ?? null);
          const thread =
            threadId && !target
              ? yield* threads.getThreadRecords(threadId, []).pipe(
                  Effect.map((records) => records.thread),
                  Effect.orElseSucceed(() => null),
                )
              : null;
          const projectId = thread?.projectId ?? project?.id ?? null;
          if (
            (input.projectId && input.projectId !== projectId) ||
            (input.threadId && input.threadId !== threadId)
          )
            return null;
          return {
            ...item,
            processName,
            url: `http://localhost:${port}`,
            commandLine: info.commandLine,
            startedAt: info.startedAt,
            cwd,
            projectId,
            threadId,
            worktreePath: terminal?.worktreePath ?? tree?.worktreePath ?? null,
            ownedByTerminal: !!terminal,
          };
        }),
        { concurrency: 6 },
      );
      // Cwd attribution may have run lsof. Re-read fresh process identity and socket ownership
      // immediately before signaling so PID reuse cannot hit a replacement process.
      if (target) {
        const found = entries.find((entry) => entry !== null);
        if (!found) return [];
        const freshTable = yield* processes();
        const freshInfo = freshTable.get(target.pid);
        if (!freshInfo) return [];
        const freshSocket = (yield* sockets(freshTable)).find(
          (item) => item.port === target.port && item.pid === target.pid,
        );
        if (!freshSocket) return [];
        const freshName = path.basename(freshSocket.processName);
        if (
          freshInfo.startedAt !== target.startedAt ||
          freshName !== target.processName ||
          freshInfo.startedAt !== found.startedAt ||
          freshName !== found.processName
        )
          return [];
        return [found];
      }
      return entries.filter((entry) => entry !== null);
    },
    Effect.timeout("2 seconds"),
    Effect.mapError((error) => (isPortsError(error) ? error : unavailable())),
  );

  const list = Effect.fn("ListeningPortsService.list")(function* (input: ListListeningPortsInput) {
    return yield* scan(input);
  });
  const killPort = Effect.fn("ListeningPortsService.killPort")(function* (input: KillPortInput) {
    if (
      !Number.isSafeInteger(input.pid) ||
      input.pid <= 1 ||
      input.pid === process.pid ||
      input.pid === process.ppid
    )
      return yield* stale();
    const [entry] = yield* scan({}, input);
    if (!entry) return yield* stale();
    if (entry.startedAt !== input.startedAt || entry.processName !== input.processName)
      return yield* stale();
    const signal = (name: "SIGTERM" | "SIGKILL") =>
      Effect.try({
        try: () => process.kill(input.pid, name),
        catch: () => new ListeningPortsError({ message: "Could not stop the server." }),
      });
    yield* signal("SIGTERM");
    if (platform === "win32") return;
    yield* Effect.sleep("2 seconds");
    const [remaining] = yield* scan({}, input);
    if (!remaining) return;
    if (
      !entry.startedAt ||
      remaining.startedAt !== entry.startedAt ||
      remaining.processName !== entry.processName
    )
      return yield* stale();
    yield* signal("SIGKILL");
  });
  return ListeningPortsService.of({ list, killPort });
});

export const layer = Layer.effect(ListeningPortsService, make);
