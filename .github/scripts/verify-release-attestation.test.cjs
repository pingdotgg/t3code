const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  assertNoStaleReleaseBinaries,
  verifyReleaseInventory,
} = require("./verify-release-attestation.cjs");

const sha256 = (content) => crypto.createHash("sha256").update(content).digest("hex");

function makeFixture(
  files = { "T3-Code-arm64.dmg": "dmg-bytes", "t3-1.0.0-win-x64.zip": "zip-bytes" },
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t3-verify-attestation-"));
  const assetsDir = path.join(root, "release-assets");
  const attestationDir = path.join(root, "release-attestation");
  fs.mkdirSync(assetsDir);
  fs.mkdirSync(attestationDir);

  const lines = Object.entries(files)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, body]) => {
      fs.writeFileSync(path.join(assetsDir, name), body);
      return `${sha256(body)}  ${name}`;
    });
  const checksumsPath = path.join(attestationDir, "checksums.txt");
  fs.writeFileSync(checksumsPath, `${lines.join("\n")}\n`);
  fs.writeFileSync(
    path.join(attestationDir, "release.sigstore.json"),
    '{"mediaType":"sigstore"}\n',
  );

  return {
    root,
    assetsDir,
    attestationDir,
    checksumsPath,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test("verifyReleaseInventory accepts an exact match and copies release.sigstore.json", async () => {
  const fixture = makeFixture();
  try {
    fs.writeFileSync(path.join(fixture.assetsDir, "latest.yml"), "version: 1.0.0\n");
    await verifyReleaseInventory(fixture);
    assert.equal(
      fs.readFileSync(path.join(fixture.assetsDir, "release.sigstore.json"), "utf8"),
      '{"mediaType":"sigstore"}\n',
    );
  } finally {
    fixture.cleanup();
  }
});

test("verifyReleaseInventory rejects hidden, extra, missing, modified, and symlinked binaries", async () => {
  const cases = [
    {
      name: "hidden binary",
      mutate: (f) => fs.writeFileSync(path.join(f.assetsDir, ".fixture.exe"), "hidden"),
      pattern: /Unexpected unattested release binary: \.fixture\.exe/,
    },
    {
      name: "modified binary",
      mutate: (f) => fs.writeFileSync(path.join(f.assetsDir, "T3-Code-arm64.dmg"), "tampered"),
      pattern: /Checksum mismatch for T3-Code-arm64\.dmg/,
    },
    {
      name: "missing binary",
      mutate: (f) => fs.unlinkSync(path.join(f.assetsDir, "t3-1.0.0-win-x64.zip")),
      pattern: /Missing attested release binary: t3-1\.0\.0-win-x64\.zip/,
    },
    {
      name: "symlinked binary",
      mutate: (f) => {
        const target = path.join(f.assetsDir, "T3-Code-arm64.dmg");
        fs.unlinkSync(target);
        fs.symlinkSync(path.join(f.assetsDir, "t3-1.0.0-win-x64.zip"), target);
      },
      pattern: /Expected regular release asset file: T3-Code-arm64\.dmg/,
    },
    {
      name: "empty bundle",
      mutate: (f) => fs.writeFileSync(path.join(f.attestationDir, "release.sigstore.json"), ""),
      pattern: /Release attestation bundle is missing or empty/,
    },
  ];

  for (const scenario of cases) {
    const fixture = makeFixture();
    try {
      scenario.mutate(fixture);
      await assert.rejects(() => verifyReleaseInventory(fixture), scenario.pattern, scenario.name);
    } finally {
      fixture.cleanup();
    }
  }
});

test("assertNoStaleReleaseBinaries rejects already-published releases and stale draft binaries", async () => {
  const fixture = makeFixture();
  try {
    const pages = {
      null: {
        nodes: [{ databaseId: 10, tagName: "v0.9.0", isDraft: false }],
        pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
      },
      "cursor-2": {
        nodes: [null, { databaseId: 42, tagName: "v1.0.0", isDraft: true }],
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
    const makeGithub = (assets) => ({
      async graphql(_query, { cursor }) {
        return { repository: { releases: pages[String(cursor)] } };
      },
      rest: { repos: { listReleaseAssets: Symbol("listReleaseAssets") } },
      async paginate(_endpoint, { release_id }) {
        assert.equal(release_id, 42);
        return assets.map((name) => ({ name }));
      },
    });
    const context = { repo: { owner: "pingdotgg", repo: "t3code" } };

    await assertNoStaleReleaseBinaries({
      github: makeGithub([
        "T3-Code-arm64.dmg",
        "latest.yml",
        "SHA256SUMS",
        "release.sigstore.json",
      ]),
      context,
      tag: "v1.0.0",
      checksumsPath: fixture.checksumsPath,
    });

    await assert.rejects(
      () =>
        assertNoStaleReleaseBinaries({
          github: makeGithub([]),
          context,
          tag: "v0.9.0",
          checksumsPath: fixture.checksumsPath,
        }),
      /Refusing to overwrite assets on already-published release v0\.9\.0/,
    );

    await assert.rejects(
      () =>
        assertNoStaleReleaseBinaries({
          github: makeGithub(["T3-Code-arm64.dmg", "T3-Code-stale-x64.exe"]),
          context,
          tag: "v1.0.0",
          checksumsPath: fixture.checksumsPath,
        }),
      /Existing release v1\.0\.0 has unattested binary asset: T3-Code-stale-x64\.exe/,
    );

    await assert.rejects(
      () =>
        assertNoStaleReleaseBinaries({
          github: makeGithub(["T3-Code-arm64.dmg", "T3-Code-setup.EXE"]),
          context,
          tag: "v1.0.0",
          checksumsPath: fixture.checksumsPath,
        }),
      /Existing release v1\.0\.0 has unattested binary asset: T3-Code-setup\.EXE/,
    );
  } finally {
    fixture.cleanup();
  }
});
