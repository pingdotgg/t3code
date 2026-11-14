const MINIMUM_RELEASE_GAP_MS = 6 * 60 * 60 * 1000;

function repositoryDefaultBranch(context) {
  const branch = context.payload.repository?.default_branch;
  if (!branch) {
    throw new Error("GitHub did not provide the repository default branch.");
  }
  return branch;
}

async function assertCommitOnDefaultBranch({ github, context, sha }) {
  const defaultBranch = repositoryDefaultBranch(context);
  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    ...context.repo,
    basehead: `${sha}...${defaultBranch}`,
    per_page: 1,
  });
  if (comparison.status !== "ahead" && comparison.status !== "identical") {
    throw new Error(
      `Release commit ${sha} is not contained in ${defaultBranch} (${comparison.status}).`,
    );
  }
}

async function assertReleaseSource({ github, context, releaseChannel }) {
  if (releaseChannel === "preview") return;
  if (releaseChannel !== "stable" && releaseChannel !== "nightly") {
    throw new Error(`Unsupported release channel: ${releaseChannel}`);
  }

  const defaultBranch = repositoryDefaultBranch(context);
  if (context.eventName === "workflow_dispatch" && context.ref !== `refs/heads/${defaultBranch}`) {
    throw new Error(
      `${releaseChannel} releases must be dispatched from ${defaultBranch}; selected ${context.ref}. Use the preview channel for branch builds.`,
    );
  }

  await assertCommitOnDefaultBranch({ github, context, sha: context.sha });
}

function nightlyVersion(tag) {
  const match = /^(?:nightly-)?v(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/.exec(tag);
  return match?.slice(1).map(Number);
}

function compareNightlies(left, right) {
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

// Only the three fields the gate reads. The REST list also returns every asset,
// which made a full scan tens of megabytes.
const RELEASES_QUERY = `
  query ($owner: String!, $repo: String!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        pageInfo { hasNextPage endCursor }
        nodes { tagName isDraft publishedAt }
      }
    }
  }
`;

// A retry can publish an older version last. Match updater version order across all pages.
// Only the six-hour cooldown can be decided from a single publication timestamp.
async function findLatestNightly({ github, context, isInGap }) {
  let latest;
  let latestRun;
  let cursor = null;
  do {
    const { repository } = await github.graphql(RELEASES_QUERY, { ...context.repo, cursor });
    const { nodes, pageInfo } = repository.releases;
    for (const release of nodes) {
      if (release.isDraft || !release.publishedAt) continue;
      const version = nightlyVersion(release.tagName);
      if (!version) continue;
      if (isInGap?.(release)) return { ...release, version };
      if (!latest || compareNightlies(version, latest.version) > 0) {
        latest = { ...release, version };
      }
      if (!latestRun || version.at(-1) > latestRun.version.at(-1)) {
        latestRun = { ...release, version };
      }
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);
  return latest && { ...latest, latestRun };
}

async function assertNightlyOrder({ github, context, tag }) {
  const candidate = nightlyVersion(tag);
  if (!candidate) throw new Error(`Invalid nightly tag: ${tag}`);
  const latest = await findLatestNightly({ github, context });
  if (!latest) return;

  // A full rerun can regenerate the date after midnight, but keeps its original run number.
  if (compareNightlies(candidate, latest.version) < 0) {
    throw new Error(
      `Refusing to publish ${tag}. A newer nightly already shipped: ${latest.tagName}.`,
    );
  }
  if (candidate.at(-1) < latest.latestRun.version.at(-1)) {
    throw new Error(
      `Refusing to publish ${tag}. A newer nightly already shipped: ${latest.latestRun.tagName}.`,
    );
  }
}

async function shouldReleaseNightly({ github, context, core, now = Date.now() }) {
  const isInGap = (release) => now - Date.parse(release.publishedAt) < MINIMUM_RELEASE_GAP_MS;
  const lastNightly = await findLatestNightly({ github, context, isInGap });

  if (!lastNightly) {
    core.info("No published nightly found. Proceeding with release.");
    return true;
  }

  const tag = lastNightly.tagName;
  if (isInGap(lastNightly)) {
    core.info(`Nightly ${tag} was published less than six hours ago. Skipping.`);
    return false;
  }

  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    ...context.repo,
    basehead: `${tag}...${context.sha}`,
    per_page: 1,
  });
  if (comparison.status === "diverged") {
    // A rebasing fork leaves every old tag on a pre-rebase commit, so history cannot order them.
    const [tagCommit, candidateCommit] = await Promise.all([
      github.rest.repos.getCommit({ ...context.repo, ref: tag }),
      github.rest.repos.getCommit({ ...context.repo, ref: context.sha }),
    ]);
    if (tagCommit.data.commit.tree.sha === candidateCommit.data.commit.tree.sha) {
      core.info(`${tag} was cut on a rebased commit with identical content. Skipping.`);
      return false;
    }
    core.warning(
      `${tag} is not an ancestor of ${context.sha} (history was rewritten), but the content differs. Releasing.`,
    );
    return true;
  }
  if (comparison.status !== "ahead") {
    core.warning(
      `Candidate commit is ${comparison.status} relative to ${tag}. Skipping the nightly release.`,
    );
    return false;
  }

  core.info(`New commits since ${tag}, and the six-hour gap has passed.`);
  return true;
}

// Stable builds take the newest nightly whose commit is on the default branch.
// A rebasing fork leaves old tags on pre-rebase commits, so walk newest to oldest.
async function resolveLatestNightlyCommit({ github, context, core }) {
  const nightlies = [];
  let cursor = null;
  do {
    const { repository } = await github.graphql(RELEASES_QUERY, { ...context.repo, cursor });
    const { nodes, pageInfo } = repository.releases;
    for (const release of nodes) {
      if (release.isDraft || !release.publishedAt) continue;
      const version = nightlyVersion(release.tagName);
      if (version) nightlies.push({ ...release, version });
    }
    cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (cursor);

  if (nightlies.length === 0) {
    throw new Error("No published nightly found. Stable releases build the latest nightly commit.");
  }

  nightlies.sort((a, b) => compareNightlies(b.version, a.version));
  for (const nightly of nightlies) {
    const tag = nightly.tagName;
    const { data: commit } = await github.rest.repos.getCommit({ ...context.repo, ref: tag });
    try {
      await assertCommitOnDefaultBranch({ github, context, sha: commit.sha });
    } catch (error) {
      core.warning(`Skipping nightly ${tag}: ${error.message}`);
      continue;
    }
    const version = nightly.version.slice(0, 3).join(".");
    core.info(`Latest nightly ${tag} shipped ${commit.sha} as a preview of ${version}.`);
    return { tag, sha: commit.sha, version };
  }

  throw new Error(
    `No published nightly is contained in ${repositoryDefaultBranch(context)}. Run a nightly release first.`,
  );
}

async function readNightlyPointer({
  context,
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  expectedTag,
}) {
  const base = `https://github.com/${context.repo.owner}/${context.repo.repo}`;
  // Uploading deletes the old asset first. A download error must never trigger a rewrite.
  // On read-back, GitHub can serve the replaced asset for more than 20s, so allow ~3 minutes.
  const attempts = expectedTag ? 18 : 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const pointer = await fetch(`${base}/releases/download/update-feed/nightly.json`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!pointer.ok && pointer.status !== 404) {
        throw new Error(`The update-feed pointer answered HTTP ${pointer.status}.`);
      }
      let tag;
      if (pointer.ok) {
        const body = await pointer.text();
        try {
          tag = JSON.parse(body)?.tag_name;
        } catch {}
      }
      if (expectedTag && tag !== expectedTag) {
        throw new Error(`Expected nightly.json to offer ${expectedTag}, got ${tag ?? "no tag"}.`);
      }
      return tag;
    } catch (error) {
      if (attempt === attempts) throw error;
      await sleep(10_000);
    }
  }
}

async function readNightlyUpdateFeed({ github, context, fetch = globalThis.fetch, sleep }) {
  const latest = await findLatestNightly({ github, context });
  if (!latest) return {};

  const pointerTag = await readNightlyPointer({ context, fetch, sleep });
  const result = { tag: latest.tagName, pointerTag };

  // Older installs take the first nightly from GitHub's ten most recent tags.
  const base = `https://github.com/${context.repo.owner}/${context.repo.repo}`;
  try {
    const feed = await fetch(`${base}/releases.atom`, { signal: AbortSignal.timeout(30_000) });
    const body = feed.ok ? await feed.text() : "";
    if (!/<feed[\s>]/.test(body)) return result;
    const feedTags = Array.from(body.matchAll(/href="[^"]*\/releases\/tag\/([^"]+)"/g), (match) =>
      decodeURIComponent(match[1]),
    );
    const feedNightly = feedTags.find((tag) => /^v?\d+\.\d+\.\d+-nightly\./.test(tag));
    return { ...result, feedTags, feedNightly };
  } catch {
    return result;
  }
}

module.exports = {
  assertCommitOnDefaultBranch,
  assertReleaseSource,
  assertNightlyOrder,
  shouldReleaseNightly,
  resolveLatestNightlyCommit,
  readNightlyUpdateFeed,
  readNightlyPointer,
};
