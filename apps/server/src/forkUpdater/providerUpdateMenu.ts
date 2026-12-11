// @effect-diagnostics nodeBuiltinImport:off - This bridge talks to the fork's detached macOS helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { ServerProviderUpdateState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// One atomic sidecar per installation job. Independent T3 servers must not overwrite each other,
// and the shell updater retains exclusive ownership of its own status document.
export function providerUpdateMenu(provider: string, instanceId: string, startedAt: number) {
  const home = NodeOS.homedir();
  const helper =
    process.env.T3_FORK_UPDATE_HELPER ??
    NodePath.join(home, "dev/t3code-fork-update/bin/t3-fork-update-status");
  const statusPath =
    process.env.T3_FORK_UPDATE_STATUS ?? NodePath.join(home, ".t3/fork-update-status.json");
  const pidfile = NodePath.join(NodePath.dirname(NodePath.dirname(helper)), "status-helper.pid");
  const directory = `${statusPath}.providers`;
  const file = NodePath.join(directory, `${NodeCrypto.randomUUID()}.json`);
  return (state: ServerProviderUpdateState | null) =>
    Effect.flatMap(HostProcess.Platform, (platform) =>
      platform !== "darwin"
        ? Effect.void
        : Effect.promise(async () => {
            try {
              if (!state) {
                await NodeFSP.rm(file, { force: true });
                return;
              }
              await NodeFSP.access(helper, NodeFSP.constants.X_OK);
              await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
              await NodeFSP.writeFile(
                `${file}.tmp`,
                encodeJson({
                  provider,
                  instanceId,
                  startedAt,
                  pid: process.pid,
                  status: state.status,
                  message: state.message?.slice(0, 500),
                  finishedAt: state.finishedAt ? Date.parse(state.finishedAt) / 1000 : null,
                }),
                { mode: 0o600 },
              );
              await NodeFSP.rename(`${file}.tmp`, file);
              if (state.status === "queued") {
                // The helper takes a singleton lock shared with launches from the shell updater.
                const child = NodeChildProcess.spawn(helper, [statusPath, pidfile], {
                  detached: true,
                  stdio: "ignore",
                });
                child.on("error", () => {});
                child.unref();
              }
            } catch {
              // Reporting must never block maintenance when the optional helper is unavailable.
            }
          }),
    );
}
