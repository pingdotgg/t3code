import { assert, it } from "@effect/vitest";
import { configureLinuxArchives } from "./linux-archives.ts";

it("sorts standalone and bundled Debian archives while retaining caller tar options", () => {
  for (const target of ["deb", "AppImage"]) {
    const env: NodeJS.ProcessEnv = { TAR_OPTIONS: "--atime-preserve" };
    configureLinuxArchives(env, target);
    assert.deepEqual(env, { XZ_DEFAULTS: "-T0", TAR_OPTIONS: "--atime-preserve --sort=name" });
  }
});

it("keeps the existing tar order for other targets", () => {
  const env: NodeJS.ProcessEnv = {};
  configureLinuxArchives(env, "dir");
  assert.deepEqual(env, { XZ_DEFAULTS: "-T0" });
});
