import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ProcessRunner from "../../processRunner.ts";

export function linuxListenerOwners(
  tables: readonly string[],
  port: number,
): readonly number[] | undefined {
  const owners = new Set<number>();
  for (const table of tables) {
    for (const line of table.trim().split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      const local = fields[1]?.split(":");
      if (fields[3] !== "0A" || !local || Number.parseInt(local[1] ?? "", 16) !== port) continue;
      const address = local[0]?.toUpperCase();
      if (
        address !== "0100007F" &&
        address !== "00000000" &&
        address !== "00000000000000000000000000000000" &&
        address !== "0000000000000000FFFF00000100007F"
      )
        continue;
      const uid = fields[7];
      if (!uid || !/^\d+$/.test(uid)) return undefined;
      owners.add(Number(uid));
    }
  }
  return owners.size ? [...owners] : undefined;
}

export function macListenerOwners(output: string, port: number): readonly number[] | undefined {
  const owners = new Set<number>();
  let uid: number | undefined;
  let processSeen = false;
  const addresses = new Set([`127.0.0.1:${port}`, `*:${port}`, `[::ffff:127.0.0.1]:${port}`]);
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      if (!/^p\d+$/.test(line)) return undefined;
      processSeen = true;
      uid = undefined;
    } else if (line.startsWith("u")) {
      uid = /^u\d+$/.test(line) ? Number(line.slice(1)) : undefined;
      if (!Number.isSafeInteger(uid)) return undefined;
    } else if (line.startsWith("n") && addresses.has(line.slice(1))) {
      if (!processSeen || uid === undefined) return undefined;
      owners.add(uid);
    }
  }
  return owners.size ? [...owners] : undefined;
}

const readListenerOwners = Effect.fn("MtalkUsage.listenerOwners")(
  function* (port: number) {
    const platform = yield* HostProcess.Platform;
    if (platform === "linux") {
      const fs = yield* FileSystem.FileSystem;
      const tcp = yield* fs.readFileString("/proc/net/tcp");
      const tcp6 = (yield* fs.exists("/proc/net/tcp6"))
        ? yield* fs.readFileString("/proc/net/tcp6")
        : undefined;
      return linuxListenerOwners(tcp6 === undefined ? [tcp] : [tcp, tcp6], port);
    }
    if (platform !== "darwin") return undefined;
    const runner = yield* ProcessRunner.make();
    const result = yield* runner.run({
      command: "/usr/sbin/lsof",
      args: ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fun"],
      timeout: "10 seconds",
      maxOutputBytes: 64 * 1024,
    });
    if (
      Number(result.code) !== 0 ||
      result.timedOut ||
      result.stdoutTruncated ||
      result.stdoutInvalidUtf8 ||
      result.stderr.trim()
    )
      return undefined;
    return macListenerOwners(result.stdout, port);
  },
  Effect.provide(NodeServices.layer),
  Effect.timeout("12 seconds"),
  Effect.orElseSucceed(() => undefined),
);

export const UsageListenerOwnership = Context.Reference<{
  readonly owners: (port: number) => Effect.Effect<readonly number[] | undefined>;
}>("mtalk/usage/listenerOwnership", { defaultValue: () => ({ owners: readListenerOwners }) });
