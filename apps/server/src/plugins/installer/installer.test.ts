// @effect-diagnostics nodeBuiltinImport:off -- Inspect plugin files written by the isolated CLI.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { PLUGIN_FIXTURES } from "../fixtures/index.ts";
import { PLUGIN_LOCKFILE_NAME, pluginLockfileSnapshotPath, pluginPackageDir } from "../paths.ts";
import {
  readInstalledRecords,
  verifyLinkedInstall,
  verifyPackageSources,
  verifyRejectedInstalls,
  withPluginCli,
} from "./installer.testkit.ts";

describe("Refresh plugin installer", () => {
  it(
    "S1: links a local plugin, creates its data directory and lists it as enabled",
    verifyLinkedInstall,
  );
  it(
    "S2: rejects incompatible or failing packages without modifying installed state",
    verifyRejectedInstalls,
  );

  it(
    "installs npm, tarball, and git sources using local fixtures and rolls back a failed package",
    verifyPackageSources,
  );

  it("replaces an installed version and records an explicitly accepted compatibility risk", () =>
    withPluginCli(async ({ cli, cliAtVersion, stateDir }) => {
      await cli("add", PLUGIN_FIXTURES.valid, "--link");
      await cliAtVersion("0.2.0", "add", PLUGIN_FIXTURES.validV2, "--link");
      await expect(readInstalledRecords(stateDir)).resolves.toMatchObject([
        { id: "fixture.valid", version: "0.2.0", status: "enabled" },
      ]);
      await expect(
        cliAtVersion("0.2.0", "add", PLUGIN_FIXTURES.valid, "--link"),
      ).rejects.toMatchObject({ stderr: expect.stringContaining("plugin requires ^0.1.0") });
      await expect(cli("list")).resolves.toBe("fixture.valid\t0.2.0\tenabled\n");
      await cliAtVersion("0.2.0", "add", PLUGIN_FIXTURES.valid, "--link", "--accept-risk");
      await expect(cli("list")).resolves.toBe(
        "fixture.valid\t0.1.0\tenabled (compatibility risk accepted)\n",
      );
    }));

  it("reuses the saved lockfile only for a same-version reinstall and takes an upgrade's own lockfile", () =>
    withPluginCli(async ({ cli, home, stateDir }) => {
      const id = "fixture.valid";
      const source = NodePath.join(home, "source");
      await NodeFSP.cp(PLUGIN_FIXTURES.valid, source, { recursive: true });
      const pkg = NodePath.join(source, "package.json");
      const manifest = await NodeFSP.readFile(pkg, "utf8");
      await cli("add", source);
      const installed = NodePath.join(pluginPackageDir(stateDir, id), PLUGIN_LOCKFILE_NAME);
      const snapshot = pluginLockfileSnapshotPath(stateDir, id);
      const original = await NodeFSP.readFile(installed, "utf8");
      await expect(NodeFSP.readFile(snapshot, "utf8")).resolves.toBe(original);

      const saved = original + "\n# Saved per-plugin lockfile\n";
      await NodeFSP.writeFile(snapshot, saved);
      await NodeFSP.writeFile(installed, "# Changed installed lockfile\n");
      await NodeFSP.writeFile(
        pkg,
        JSON.stringify({
          ...JSON.parse(manifest),
          scripts: { postinstall: 'node -e "process.exit(1)"' },
        }),
      );
      await expect(cli("add", source)).rejects.toMatchObject({
        stderr: expect.stringContaining("pnpm install exited with code 1"),
      });
      await expect(NodeFSP.readFile(snapshot, "utf8")).resolves.toBe(saved);
      await expect(NodeFSP.readFile(installed, "utf8")).resolves.toBe(
        "# Changed installed lockfile\n",
      );

      await NodeFSP.writeFile(pkg, manifest);
      await NodeFSP.writeFile(NodePath.join(source, PLUGIN_LOCKFILE_NAME), original);
      await cli("add", source);
      await expect(NodeFSP.readFile(installed, "utf8")).resolves.toBe(saved);
      await expect(NodeFSP.readFile(snapshot, "utf8")).resolves.toBe(saved);

      await NodeFSP.writeFile(pkg, JSON.stringify({ ...JSON.parse(manifest), version: "0.1.1" }));
      await cli("add", source);
      await expect(cli("list")).resolves.toBe("fixture.valid\t0.1.1\tenabled\n");
      const upgraded = await NodeFSP.readFile(installed, "utf8");
      expect(upgraded).toBe(original);
      await expect(NodeFSP.readFile(snapshot, "utf8")).resolves.toBe(upgraded);
    }));
});
