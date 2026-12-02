// @effect-diagnostics nodeBuiltinImport:off -- Exercise real files and symlinks.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { verifyPackagedMacBackendManifest } from "./backendIntegrity.ts";
import {
  backendEntryPath,
  backendNodePath,
  makeBackendIntegrityFixture,
} from "./backendIntegrity.testkit.ts";

it("verifies every entry in the sealed manifest", async () => {
  const fixture = await makeBackendIntegrityFixture();
  await using _tmp = fixture.tmp;
  expect(await verifyPackagedMacBackendManifest(fixture)).toEqual({ ok: true, checkedFiles: 3 });
  expect(
    await verifyPackagedMacBackendManifest({ ...fixture, appPath: fixture.resourcesPath }),
  ).toMatchObject({ ok: false });
});

it.each(["extra file", "extra symlink"])("rejects an %s inside node-sidecar", async (kind) => {
  const fixture = await makeBackendIntegrityFixture();
  await using _tmp = fixture.tmp;
  const failedPath = "node-sidecar/extra/nested.js";
  const extra = fixture.resolve(failedPath);
  await NodeFSP.mkdir(NodePath.dirname(extra), { recursive: true });
  if (kind === "extra symlink") await NodeFSP.symlink(fixture.resolve(backendEntryPath), extra);
  else await NodeFSP.writeFile(extra, "unsealed file");
  expect(await verifyPackagedMacBackendManifest(fixture)).toEqual({
    ok: false,
    reason: "The backend sidecar does not match the sealed file set.",
    failedPath,
  });
});

it.each(["missing", "invalid JSON"])("rejects a %s manifest", async (kind) => {
  const fixture = await makeBackendIntegrityFixture();
  await using _tmp = fixture.tmp;
  if (kind === "missing") await NodeFSP.unlink(fixture.manifestPath);
  else await NodeFSP.writeFile(fixture.manifestPath, "{");
  expect(await verifyPackagedMacBackendManifest(fixture)).toEqual({
    ok: false,
    reason: "The sealed backend manifest is missing or unreadable.",
  });
});

it.each(["../outside", "node-sidecar/../runtime/node", "/absolute", "a\0b", "a//b", "a\\b"])(
  "rejects unsafe manifest path %j without echoing it",
  async (path) => {
    const fixture = await makeBackendIntegrityFixture();
    await using _tmp = fixture.tmp;
    await NodeFSP.writeFile(
      fixture.manifestPath,
      JSON.stringify({
        ...fixture.manifest,
        entries: { ...fixture.manifest.entries, [path]: "0".repeat(64) },
      }),
    );
    expect(await verifyPackagedMacBackendManifest(fixture)).toEqual({
      ok: false,
      reason: "The sealed backend manifest contains an invalid entry.",
    });
  },
);

it.each([
  { version: 2, entries: {} },
  { version: 1, entries: [] },
  { version: 1, entries: {} },
  { version: 1, entries: { [backendNodePath]: "a".repeat(64) } },
  { version: 1, entries: { [backendNodePath]: "A".repeat(64) } },
])("rejects invalid manifest %j", async (manifest) => {
  const fixture = await makeBackendIntegrityFixture();
  await using _tmp = fixture.tmp;
  await NodeFSP.writeFile(fixture.manifestPath, JSON.stringify(manifest));
  expect(await verifyPackagedMacBackendManifest(fixture)).toMatchObject({ ok: false });
});

it.each([backendNodePath, backendEntryPath])("rejects a byte changed in %s", async (failedPath) => {
  const fixture = await makeBackendIntegrityFixture();
  await using _tmp = fixture.tmp;
  await NodeFSP.writeFile(fixture.resolve(failedPath), `X${failedPath.slice(1)}`);
  expect(await verifyPackagedMacBackendManifest(fixture)).toEqual({
    ok: false,
    reason: "A sealed backend file does not match its digest.",
    failedPath,
  });
});

it.each(["missing", "directory", "file symlink", "parent symlink"])(
  "rejects %s in the sealed file's path",
  async (kind) => {
    const fixture = await makeBackendIntegrityFixture();
    await using tmp = fixture.tmp;
    const node = fixture.resolve(backendNodePath);
    if (kind === "file symlink") {
      const outside = NodePath.join(tmp.path, "node");
      await NodeFSP.rename(node, outside);
      await NodeFSP.symlink(outside, node, "file");
    } else if (kind === "parent symlink") {
      const runtime = NodePath.dirname(node);
      const outside = NodePath.join(tmp.path, "runtime");
      await NodeFSP.rename(runtime, outside);
      await NodeFSP.symlink(outside, runtime, "dir");
    } else {
      await NodeFSP.unlink(node);
      if (kind === "directory") await NodeFSP.mkdir(node);
    }
    expect(await verifyPackagedMacBackendManifest(fixture)).toEqual({
      ok: false,
      reason: "A sealed backend file is missing or unsafe.",
      failedPath: backendNodePath,
    });
  },
);
