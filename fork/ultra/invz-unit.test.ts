// Run: node --test fork/ultra/invz-unit.test.ts
// A zone's unit keeps its confinement (systemd-analyze security 2.4, from 8.1): no capabilities, the kernel and devices out of
// reach, and systemd's service syscalls plus @mount only, the mount family bubblewrap needs (fork/ultra/agent-proof.sh).
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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

NodeTest.test(
  "a zone's unit omits RestrictSUIDSGID so GNU tar 1.35 can extract Codex and runtime archives",
  () => {
    NodeAssert.equal(settings.get("RestrictSUIDSGID"), undefined);
  },
);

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

// The server asks npm, at each start, how current its agents are (upstream's provider-core maintenanceResolver.ts: npm
// outdated and npm ls), and agents fetch with npx: each left its download in ~/.npm for good, a packument at a time.
NodeTest.test(
  "npm's cache in a zone is one run's: emptied at each start, by the zone's user, never ~/.npm",
  () => {
    const lines = unit.split("\n");
    const cache =
      lines
        .find((line) => line.startsWith("Environment=npm_config_cache="))
        ?.slice("Environment=npm_config_cache=".length) ?? "";
    // A folder of the home's own: no folder of the zone's, which it could make a link, on the way to it.
    NodeAssert.equal(cache, `${settings.get("ReadWritePaths")}/.npm-run`);
    const opens = lines.indexOf(
      `ExecStartPre=-/usr/bin/find ${cache} -maxdepth 0 -type d -exec /usr/bin/chmod -R u+rwX {} +`,
    );
    const empties = lines.indexOf(`ExecStartPre=-/usr/bin/rm -rf ${cache}`);
    const makes = lines.indexOf(`ExecStartPre=-/usr/bin/mkdir -m 0700 ${cache}`);
    NodeAssert.ok(
      opens >= 0 && empties > opens && makes > empties,
      "opened, emptied, made again: by the zone's user (no +), never failing the start (-)",
    );
    NodeAssert.ok(makes < lines.findIndex((line) => line.startsWith("ExecStart=")));
    // The lines as the unit runs them, in a folder whose path has a space: split first, each argument then given its path.
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv npm-run-"));
    const folder = NodePath.join(dir, ".npm-run");
    const elsewhere = NodePath.join(dir, "elsewhere");
    const run = () => {
      for (const index of [opens, empties, makes]) {
        // The unit's own /usr/bin tools, or the same ones by name where they live elsewhere (a Mac's /bin).
        const [tool, ...args] = lines[index]!.slice("ExecStartPre=-".length)
          .split(" ")
          .map((arg) => arg.replace(cache, folder))
          .map((arg) =>
            arg.startsWith("/usr/bin/") && !NodeFS.existsSync(arg) ? NodePath.basename(arg) : arg,
          );
        NodeAssert.equal(NodeChildProcess.spawnSync(tool!, args).status, 0, lines[index]);
      }
    };
    const untouched = () => {
      NodeAssert.ok(
        NodeFS.existsSync(NodePath.join(elsewhere, "kept")),
        "a link's target was emptied",
      );
      NodeAssert.equal(
        NodeFS.statSync(elsewhere).mode & 0o777,
        0o500,
        "a link's target was opened",
      );
    };
    const locked = ["locked", "sealed", "sealed/inner"].map((name) => NodePath.join(folder, name));
    try {
      NodeFS.mkdirSync(elsewhere);
      NodeFS.writeFileSync(NodePath.join(elsewhere, "kept"), "");
      NodeFS.chmodSync(elsewhere, 0o500);
      // The last run left a folder it can't write, one it can't even read holding another it can't write, and a link out:
      // nothing of them is left, and what the link names stays as it was.
      for (const path of [locked[0]!, locked[2]!]) {
        NodeFS.mkdirSync(path, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(path, "kept"), "");
      }
      NodeFS.symlinkSync(elsewhere, NodePath.join(folder, "out"));
      for (const [path, mode] of [
        [locked[0]!, 0o500],
        [locked[2]!, 0o500],
        [locked[1]!, 0o000],
      ] as const)
        NodeFS.chmodSync(path, mode);
      run();
      NodeAssert.deepEqual(NodeFS.readdirSync(folder), [], "the last run's cache is still there");
      NodeAssert.equal(NodeFS.lstatSync(folder).mode & 0o777, 0o700);
      untouched();
      // The zone left a link in its place, to a folder it can't write: what the link names stays as it was.
      NodeFS.rmSync(folder, { recursive: true });
      NodeFS.symlinkSync(elsewhere, folder);
      run();
      untouched();
      const made = NodeFS.lstatSync(folder);
      NodeAssert.ok(
        made.isDirectory() && (made.mode & 0o777) === 0o700,
        `mode ${(made.mode & 0o777).toString(8)}`,
      );
    } finally {
      for (const path of [elsewhere, ...locked])
        if (NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
          NodeFS.chmodSync(path, 0o700);
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  },
);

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

NodeTest.test(
  "a zone never runs without its egress rule, and one that keeps failing tells the owner",
  () => {
    const lines = unit.split("\n");
    for (const line of [
      "Requires=invz-@ZONE@-egress.service",
      "After=tailscaled.service",
      "StartLimitIntervalSec=300",
      "StartLimitBurst=10",
      "OnFailure=sovware-alert@%n.service",
    ])
      NodeAssert.ok(lines.includes(line), line);
  },
);

// Every range the egress rule refuses, loopback aside (only nft can tell a zone's own ports apart), systemd refuses too.
NodeTest.test(
  "a second wall: systemd refuses each range the egress rule does, and the tailnet's local socket",
  () => {
    const egress = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "invz-egress.nft"),
      "utf8",
    );
    const refused = [...egress.matchAll(/ip6? daddr \{([^}]+)\} reject/g)].flatMap(([, list]) =>
      list!.split(",").map((range) => range.trim()),
    );
    const denied = (settings.get("IPAddressDeny") ?? "").split(" ");
    NodeAssert.ok(refused.length >= 8);
    for (const range of refused.filter((range) => range !== "127.0.0.0/8" && range !== "::1"))
      NodeAssert.ok(denied.includes(range), range);
    NodeAssert.ok(
      !denied.some((range) => ["127.0.0.0/8", "::1", "localhost", "any"].includes(range)),
    );
    NodeAssert.ok(unit.split("\n").includes("InaccessiblePaths=-/run/tailscale"));
  },
);

NodeTest.test("the admin pairing token each start prints never reaches the journal", () => {
  // Upstream's start output, as it is today: a change to it fails this test, to be looked at again.
  const source = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../../apps/server/src/startupAccess.ts"),
    "utf8",
  );
  for (const label of ["`Token: ${", "`Pairing URL: ${", "`App link: ${"])
    NodeAssert.ok(source.includes(label), label);
  NodeAssert.ok(
    source.includes('row += topDark ? (bottomDark ? "█" : "▀") : bottomDark ? "▄" : " ";'),
  );
  const patterns = unit
    .split("\n")
    .filter((line) => line.startsWith("LogFilterPatterns=~"))
    .map((line) => new RegExp(line.slice("LogFilterPatterns=~".length), "u"));
  NodeAssert.equal(patterns.length, 2);
  const token = "ABCDEF123456";
  const start = [
    "Invincible server is ready.",
    "Connection string: http://127.0.0.1:7490",
    `Token: ${token}`,
    `Pairing URL: http://127.0.0.1:7490/pair#token=${token}`,
    `App link: invapp://pair?pairingUrl=http%3A%2F%2F127.0.0.1%3A7490%2Fpair%23token%3D${token}`,
    "",
    "  █▀▀▀▀▀█ ▀ ▀  ▀▄█ ██▀ ▀▀▀█ █▀▀▀▀▀█",
    "  ▀▀▀▀▀▀▀ ▀ █ ▀▄█ ▀ ▀ █▄▀ █ ▀▀▀▀▀▀▀",
    "                                     ",
  ];
  const kept = start.filter((line) => !patterns.some((pattern) => pattern.test(line)));
  NodeAssert.deepEqual(kept, [
    "Invincible server is ready.",
    "Connection string: http://127.0.0.1:7490",
    "",
  ]);
});
