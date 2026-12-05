const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const BINARY_ASSET_PATTERN = /\.(?:dmg|zip|AppImage|deb|exe|tar\.gz)$/i;
const CHECKSUM_LINE_PATTERN = /^([0-9a-f]{64})  ([^\r\n/]+)$/;

// Only the three fields needed to find matching releases (including drafts).
// The REST list also returns every asset and body, making a full scan tens of MB.
const RELEASES_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        pageInfo { hasNextPage endCursor }
        nodes { databaseId tagName isDraft }
      }
    }
  }
`;

function parseChecksumsFile(checksumsPath) {
  const raw = fs.readFileSync(checksumsPath, "utf8").trimEnd();
  if (!raw) {
    throw new Error(`Signed checksum inventory is empty: ${checksumsPath}`);
  }
  const expected = new Map();
  for (const line of raw.split("\n")) {
    const match = CHECKSUM_LINE_PATTERN.exec(line);
    if (!match) {
      throw new Error(`Malformed checksum inventory line: ${line}`);
    }
    const [, digest, filename] = match;
    if (expected.has(filename)) {
      throw new Error(`Duplicate filename in checksum inventory: ${filename}`);
    }
    expected.set(filename, digest);
  }
  return expected;
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyReleaseInventory({ assetsDir, attestationDir }) {
  const checksumsPath = path.join(attestationDir, "checksums.txt");
  const bundlePath = path.join(attestationDir, "release.sigstore.json");
  const expected = parseChecksumsFile(checksumsPath);

  const entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  const seen = new Set();

  for (const entry of entries) {
    if (!BINARY_ASSET_PATTERN.test(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(`Expected regular release asset file: ${entry.name}`);
    }
    if (!expected.has(entry.name)) {
      throw new Error(`Unexpected unattested release binary: ${entry.name}`);
    }
    const actualDigest = await hashFileSha256(path.join(assetsDir, entry.name));
    const expectedDigest = expected.get(entry.name);
    if (actualDigest !== expectedDigest) {
      throw new Error(
        `Checksum mismatch for ${entry.name}: expected ${expectedDigest}, got ${actualDigest}`,
      );
    }
    seen.add(entry.name);
  }

  for (const filename of expected.keys()) {
    if (!seen.has(filename)) {
      throw new Error(`Missing attested release binary: ${filename}`);
    }
  }

  const bundleStat = fs.lstatSync(bundlePath);
  if (!bundleStat.isFile() || bundleStat.size === 0) {
    throw new Error(`Release attestation bundle is missing or empty: ${bundlePath}`);
  }
  fs.copyFileSync(bundlePath, path.join(assetsDir, "release.sigstore.json"));
}

async function assertNoStaleReleaseBinaries({ github, context, tag, checksumsPath }) {
  if (!tag) {
    throw new Error("Missing release tag for existing-release asset check.");
  }
  const expected = parseChecksumsFile(checksumsPath);

  const matchingIds = [];
  let cursor = null;
  do {
    const { repository } = await github.graphql(RELEASES_QUERY, { ...context.repo, cursor });
    const { nodes, pageInfo } = repository.releases;
    for (const release of nodes) {
      if (!release || release.tagName !== tag) continue;
      if (!release.isDraft) {
        throw new Error(
          `Refusing to overwrite assets on already-published release ${tag}; cut a new version or delete the release first.`,
        );
      }
      if (release.databaseId == null) {
        throw new Error(`Matched release for ${tag} without a databaseId.`);
      }
      matchingIds.push(release.databaseId);
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);

  for (const release_id of matchingIds) {
    const assets = await github.paginate(github.rest.repos.listReleaseAssets, {
      ...context.repo,
      release_id,
      per_page: 100,
    });
    for (const asset of assets) {
      if (BINARY_ASSET_PATTERN.test(asset.name) && !expected.has(asset.name)) {
        throw new Error(`Existing release ${tag} has unattested binary asset: ${asset.name}`);
      }
    }
  }
}

module.exports = {
  BINARY_ASSET_PATTERN,
  assertNoStaleReleaseBinaries,
  parseChecksumsFile,
  verifyReleaseInventory,
};

if (require.main === module) {
  const [command, assetsDir, attestationDir] = process.argv.slice(2);
  if (command !== "inventory" || !assetsDir || !attestationDir) {
    console.error("Usage: verify-release-attestation.cjs inventory <assetsDir> <attestationDir>");
    process.exit(1);
  }
  verifyReleaseInventory({ assetsDir, attestationDir }).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
