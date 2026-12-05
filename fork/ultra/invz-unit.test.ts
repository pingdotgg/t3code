// Run: node --test fork/ultra/invz-unit.test.ts
// A zone's unit keeps its confinement (systemd-analyze security 2.4, from 8.1): no capabilities, the kernel and devices out of
// reach, and systemd's service syscalls plus @mount only, the mount family bubblewrap needs (fork/ultra/agent-proof.sh).
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { rebrand } from "../rebrand.ts";

const unit = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "invz.service"), "utf8");
const settings = new Map(
  unit
    .split("\n")
    .filter((line) => /^[A-Z][A-Za-z]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
);

for (const [key, value] of [
  ["User", "invz-@ZONE@"],
  ["NoNewPrivileges", "yes"],
  ["CapabilityBoundingSet", ""],
  ["AmbientCapabilities", ""],
  ["ProtectSystem", "strict"],
  ["ProtectHome", "tmpfs"],
  ["PrivateTmp", "yes"],
  ["PrivateDevices", "yes"],
  ["ProtectKernelTunables", "yes"],
  ["ProtectKernelModules", "yes"],
  ["ProtectKernelLogs", "yes"],
  ["ProtectControlGroups", "yes"],
  ["ProtectClock", "yes"],
  ["ProtectHostname", "yes"],
  ["RestrictSUIDSGID", "yes"],
  ["LockPersonality", "yes"],
  ["RestrictRealtime", "yes"],
  ["RemoveIPC", "yes"],
  ["SystemCallArchitectures", "native"],
  ["RestrictAddressFamilies", "AF_UNIX AF_INET AF_INET6 AF_NETLINK"],
  ["SystemCallFilter", "@system-service @mount"],
  ["SystemCallErrorNumber", "EPERM"],
] as const)
  NodeTest.test(`a zone's unit says ${key}=${value}`, () => {
    NodeAssert.equal(settings.get(key), value);
  });

// Secret providers (1Password, Bitwarden) sit behind upstream's flag, off by default; a zone's server starts with it on.
// The built server reads upstream's variable by the name fork/rebrand.ts gives it.
const flags = /const VARIABLE = "([A-Z0-9_]+)";/.exec(
  NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../../packages/shared/src/FeatureFlags.ts"),
    "utf8",
  ),
);
NodeTest.test("a zone's server starts with secret providers on", () => {
  NodeAssert.equal(flags?.[1], "T3CODE_FEATURE_FLAGS");
  NodeAssert.ok(
    unit.split("\n").includes(`Environment=${rebrand(flags?.[1] ?? "")}=secret_providers`),
  );
});

NodeTest.test(
  "a zone's unit sets no variable by upstream's name, which the built server never reads",
  () => {
    NodeAssert.doesNotMatch(unit, /^Environment=T3CODE_/m);
  },
);

// The server runs under Effect's NodeRuntime.runMain (apps/server/src/binCli.ts), which answers systemd's SIGTERM by
// interrupting the program and exiting with the code Effect keeps for that, 130. systemd counts only 0 as clean by default,
// so every stop and restart left the zone "Failed with result 'exit-code'".
NodeTest.test(
  "a zone's stop counts as clean: systemd takes the server's exit code on SIGTERM as success",
  { timeout: 60_000 },
  async () => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
         import * as Effect from "effect/Effect";
         NodeRuntime.runMain(Effect.andThen(Effect.sync(() => console.log("ready")), Effect.never));`,
      ],
      {
        cwd: NodePath.join(import.meta.dirname, "../../apps/server"),
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const exited = new Promise<number | null>((resolve) =>
      child.once("exit", (code) => resolve(code)),
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("ready") && resolve());
      child.once("exit", () => reject(new Error("the runtime exited before it was ready")));
    });
    child.kill("SIGTERM");
    const code = await exited;
    NodeAssert.equal(code, 130);
    NodeAssert.ok(settings.get("SuccessExitStatus")?.split(" ").includes(String(code)));
  },
);
