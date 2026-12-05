// Run: node --test fork/ultra/invz-unit.test.ts
// A zone's unit keeps its confinement (systemd-analyze security 2.4, from 8.1): no capabilities, the kernel and devices out of
// reach, and systemd's service syscalls plus @mount only, the mount family bubblewrap needs (fork/ultra/agent-proof.sh).
import * as NodeAssert from "node:assert/strict";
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
