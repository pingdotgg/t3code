// oxlint-disable effecttsgo/node-builtin-import -- isolated temp directory tests for sync pointer helpers
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  readSavedDataDirPointer,
  resolveEffectiveBaseDir,
  writeSavedDataDirPointer,
} from "./dataDirPointer.ts";

describe("dataDirPointer", () => {
  it("resolves flag > env > saved pointer > default and resets cleanly", () => {
    const tmpHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-datadir-ptr-"));
    try {
      const defaultDir = NodePath.join(tmpHome, ".t3");
      const externalDir = NodePath.join(tmpHome, "external-drive", "akcode-data");

      expect(readSavedDataDirPointer(tmpHome)).toBeNull();
      expect(resolveEffectiveBaseDir({ homeDirectory: tmpHome })).toMatchObject({
        baseDir: defaultDir,
        source: "default",
      });

      writeSavedDataDirPointer(tmpHome, externalDir);
      expect(readSavedDataDirPointer(tmpHome)).toBe(externalDir);
      expect(resolveEffectiveBaseDir({ homeDirectory: tmpHome })).toMatchObject({
        baseDir: externalDir,
        source: "pointer",
      });
      expect(
        resolveEffectiveBaseDir({ homeDirectory: tmpHome, envT3Home: "/tmp/env-home" }),
      ).toMatchObject({
        baseDir: "/tmp/env-home",
        source: "env",
      });
      expect(
        resolveEffectiveBaseDir({
          homeDirectory: tmpHome,
          envT3Home: "/tmp/env-home",
          explicitBaseDir: "/tmp/flag-home",
        }),
      ).toMatchObject({
        baseDir: "/tmp/flag-home",
        source: "flag",
      });

      writeSavedDataDirPointer(tmpHome, null);
      expect(readSavedDataDirPointer(tmpHome)).toBeNull();
      expect(resolveEffectiveBaseDir({ homeDirectory: tmpHome })).toMatchObject({
        baseDir: defaultDir,
        source: "default",
      });
    } finally {
      NodeFS.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
