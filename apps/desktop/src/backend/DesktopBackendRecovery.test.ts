// oxlint-disable effecttsgo/node-builtin-import -- Checks real file permissions.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import { assert, describe, it } from "@effect/vitest";

import { recoveryDirectory } from "./DesktopBackendRecoveryDirectory.ts";

describe.runIf(NodeProcess.platform === "darwin" || NodeProcess.platform === "linux")(
  "desktop backend recovery",
  () => {
    it("skips the recovery worker only for a missing or empty owner-only directory", async () => {
      await using appData = await NodeFSP.mkdtempDisposable(
        NodePath.join(NodeOS.tmpdir(), "t3-backend-records-"),
      );
      const records = recoveryDirectory(appData.path);
      assert.isTrue(await records.hasNoPendingRecords());
      await NodeFSP.mkdir(records.path, { mode: 0o700 });
      assert.isTrue(await records.hasNoPendingRecords());
      await NodeFSP.chmod(records.path, 0o755);
      assert.isFalse(await records.hasNoPendingRecords());
      await NodeFSP.chmod(records.path, 0o700);
      await NodeFSP.writeFile(NodePath.join(records.path, "pending.partial"), "");
      assert.isFalse(await records.hasNoPendingRecords());
    });
  },
);
