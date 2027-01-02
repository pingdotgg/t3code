const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { prereleaseVersion, previousReleaseTag, stableVersion } = require("./release-version.cjs");

test("a nightly or preview is the next patch, and is never the latest release", () => {
  const build = {
    desktopVersion: "9.9.9",
    date: new Date("2026-04-13T23:59:59Z"),
    runNumber: 321,
    sha: "abcdef1234567890",
  };
  assert.deepEqual(prereleaseVersion({ ...build, channel: "nightly" }), {
    release_channel: "nightly",
    version: "9.9.10-nightly.20260413.321",
    tag: "v9.9.10-nightly.20260413.321",
    name: "T3 Code Nightly 9.9.10-nightly.20260413.321 (abcdef123456)",
    cli_dist_tag: "nightly",
    is_prerelease: true,
    make_latest: false,
  });
  const preview = prereleaseVersion({ ...build, channel: "preview" });
  assert.equal(preview.tag, "v9.9.10-preview.20260413.321");
  assert.deepEqual(
    [preview.cli_dist_tag, preview.is_prerelease, preview.make_latest],
    ["", true, false],
  );
});

test("only a plain x.y.z stable version becomes the latest release", () => {
  assert.deepEqual(stableVersion("v1.2.3"), {
    release_channel: "stable",
    version: "1.2.3",
    tag: "v1.2.3",
    name: "T3 Code v1.2.3",
    cli_dist_tag: "latest",
    is_prerelease: false,
    make_latest: true,
  });
  const candidate = stableVersion("1.2.3-rc.1");
  assert.deepEqual(
    [candidate.cli_dist_tag, candidate.is_prerelease, candidate.make_latest],
    ["", true, false],
  );
  for (const version of ["", "main", "1.2", "1.2.3 "]) {
    assert.throws(() => stableVersion(version), /Invalid release version/);
  }
});

test("publish_cli skips releases with an empty npm dist-tag", () => {
  const workflow = readFileSync(join(__dirname, "..", "workflows", "release.yml"), "utf8");
  const publishCli = workflow.split(/^  publish_cli:\n/m)[1].split(/^  [\w-]+:\n/m)[0];
  assert.match(publishCli, /^ {4}if: .*needs\.preflight\.outputs\.cli_dist_tag != ''/m);
});

for (const [channel, tag, previous, tags] of [
  ["stable", "v1.2.0", "v1.1.2", ["v1.1.0", "v1.1.3-nightly.20260619.1", "v1.1.2", "v1.2.0"]],
  [
    "stable",
    "v1.2.0",
    "v1.2.0-rc.10",
    ["v1.2.0-rc.2", "v1.2.0-rc.10", "v1.2.0-preview.20260620.1"],
  ],
  [
    "nightly",
    "v1.2.0-nightly.20260620.2",
    "nightly-v1.2.0-nightly.20260620.1",
    ["nightly-v1.2.0-nightly.20260620.1", "v1.1.0-nightly.20260619.9"],
  ],
  [
    "preview",
    "v1.2.0-preview.20260620.2",
    "v1.2.0-preview.20260620.1",
    ["v1.2.0-nightly.20260620.3", "v1.2.0-preview.20260620.1", "v1.1.9"],
  ],
  ["nightly", "v1.2.0-nightly.20260620.2", "", ["v1.1.9"]],
]) {
  test(`${channel} ${tag} follows ${previous || "no release"}`, () => {
    assert.equal(previousReleaseTag({ channel, tag, tags }), previous);
  });
}
