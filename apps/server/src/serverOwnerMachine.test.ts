// oxlint-disable effecttsgo/node-builtin-import -- The claim is a real SQLite lock on a real directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { lockOwnerMachine, ownerElsewhere } from "./serverOwnerMachine.ts";

it("names the owner's machine only to another machine and only while the claim is held", () => {
  const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dume-owner-machine-"));
  try {
    const stateDir = NodePath.join(baseDir, "userdata");
    const crashed = lockOwnerMachine(stateDir, "host-a", "boot-a");
    crashed?.close();
    assert.isUndefined(ownerElsewhere(baseDir, "boot-b"));

    const claim = lockOwnerMachine(stateDir, "host b/renamed", "boot-b");
    assert.isDefined(claim);
    // Taking the claim drops the crashed machine's entry.
    assert.isFalse(
      NodeFS.readdirSync(NodePath.join(stateDir, "server-owner-machines")).some((entry) =>
        entry.startsWith("boot-a@"),
      ),
    );
    assert.isUndefined(ownerElsewhere(baseDir, "boot-b"));
    assert.equal(ownerElsewhere(baseDir, "boot-a"), "host_b_renamed");

    claim?.close();
    assert.isUndefined(ownerElsewhere(baseDir, "boot-a"));
  } finally {
    NodeFS.rmSync(baseDir, { recursive: true, force: true });
  }
});
