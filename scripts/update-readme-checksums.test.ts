// @effect-diagnostics nodeBuiltinImport:off - sync fs for temp fixtures in tests
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  CHECKSUMS_END_MARKER,
  CHECKSUMS_START_MARKER,
  parseSha256Sums,
  renderChecksumSection,
  rewriteChecksumRegion,
  updateReadmeChecksums,
} from "./update-readme-checksums.ts";

const SUMS = [
  "08dd80e16c1b9f406a30df40cad5956e422d9db4f78d00fc753f29c931a3b938  SimplyCode-0.1.1-x64.exe",
  "ff15c4ec9bec7cf3aea4c7a32f7a313bdf03e0bb8934d9682352b4a0384251ec  t3-0.1.1-win32-x64.zip",
  "b8d8f213ceeb39d82e990ee581405ce14d7cb4b6090e994b6e38940e99e8856b  t3-0.1.1-linux-x64.tar.gz",
].join("\n");

const MAC_SUMS = [
  `${"a".repeat(64)}  SimplyCode-0.1.2-x64.exe`,
  `${"b".repeat(64)}  SimplyCode-0.1.2-arm64.dmg`,
  `${"c".repeat(64)}  SimplyCode-0.1.2-x64.dmg`,
  `${"d".repeat(64)}  t3-0.1.2-linux-x64.tar.gz`,
].join("\n");

const readmeWithMarkers = (inner: string) =>
  [
    "# SimplyCode",
    "",
    CHECKSUMS_START_MARKER,
    inner,
    CHECKSUMS_END_MARKER,
    "",
    "Trailing content stays.",
    "",
  ].join("\n");

it.effect("parses sha256sum output lines", () =>
  Effect.sync(() => {
    const entries = parseSha256Sums(`${SUMS}\n`);
    assert.equal(entries.length, 3);
    assert.equal(entries[0]?.file, "SimplyCode-0.1.1-x64.exe");
    assert.equal(
      entries[0]?.sha256,
      "08dd80e16c1b9f406a30df40cad5956e422d9db4f78d00fc753f29c931a3b938",
    );
  }),
);

it.effect("rejects malformed sha256sum lines", () =>
  Effect.sync(() => {
    assert.throws(() => parseSha256Sums("not-a-checksum line"));
  }),
);

it.effect("renders a table with the verify commands", () =>
  Effect.sync(() => {
    const section = renderChecksumSection("0.1.1", parseSha256Sums(SUMS));
    assert.include(section, "### v0.1.1");
    assert.include(section, "| `SimplyCode-0.1.1-x64.exe` | `08dd80e1");
    assert.include(section, "Get-FileHash .\\SimplyCode-0.1.1-x64.exe -Algorithm SHA256");
    assert.include(section, "sha256sum -c SHA256SUMS --ignore-missing");
  }),
);

it.effect("renders macOS checksum verification when DMGs are present", () =>
  Effect.sync(() => {
    const section = renderChecksumSection("0.1.2", parseSha256Sums(MAC_SUMS));
    assert.include(section, "| `SimplyCode-0.1.2-arm64.dmg` | `bbbb");
    assert.include(section, "| `SimplyCode-0.1.2-x64.dmg` | `cccc");
    assert.include(section, "grep 'SimplyCode-0.1.2-arm64.dmg' SHA256SUMS | shasum -a 256 -c -");
    assert.isTrue(
      section.indexOf("Windows PowerShell:") < section.indexOf("macOS:") &&
        section.indexOf("macOS:") < section.indexOf("Linux:"),
    );
  }),
);

it.effect("rewrites only the marker region", () =>
  Effect.sync(() => {
    const readme = readmeWithMarkers("old content");
    const next = rewriteChecksumRegion(readme, "new content");
    assert.include(next, `${CHECKSUMS_START_MARKER}\nnew content\n${CHECKSUMS_END_MARKER}`);
    assert.notInclude(next, "old content");
    assert.include(next, "# SimplyCode");
    assert.include(next, "Trailing content stays.");
  }),
);

it.effect("fails when the markers are missing", () =>
  Effect.sync(() => {
    assert.throws(() => rewriteChecksumRegion("# no markers here", "x"));
  }),
);

it.effect("updates a README file end to end and reports no change the second time", () =>
  Effect.gen(function* () {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "readme-checksums-"));
    const sumsPath = NodePath.join(dir, "SHA256SUMS");
    const readmePath = NodePath.join(dir, "README.md");
    NodeFS.writeFileSync(sumsPath, `${SUMS}\n`);
    NodeFS.writeFileSync(readmePath, readmeWithMarkers("placeholder"));

    const first = yield* updateReadmeChecksums("0.1.1", sumsPath, readmePath);
    assert.isTrue(first.changed);
    const written = NodeFS.readFileSync(readmePath, "utf8");
    assert.include(written, "### v0.1.1");
    assert.include(written, "ff15c4ec9bec7cf3aea4c7a32f7a313bdf03e0bb8934d9682352b4a0384251ec");
    assert.include(written, "Trailing content stays.");

    const second = yield* updateReadmeChecksums("0.1.1", sumsPath, readmePath);
    assert.isFalse(second.changed);
  }).pipe(Effect.provide(NodeServices.layer)),
);
