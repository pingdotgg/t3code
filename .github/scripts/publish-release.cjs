const fs = require("node:fs");
const path = require("node:path");

// One limit per attempt. Uploads to GitHub sometimes hang or crawl, and a fresh one usually takes
// under 20s, so early attempts give up fast. The last leaves room for a slow network.
const UPLOAD_LIMITS_SECONDS = [45, 45, 90, 180];
// No user needs CLI update patches or the Chrome Web Store package, so a failing one gives up
// early and is left out.
const EXTRA_UPLOAD_LIMITS_SECONDS = [45, 45];
const isExtra = (name) => name.endsWith(".patch") || name.startsWith("T3-Code-chrome-web-store-");

// Android browsers install an APK only when it is served as one.
const CONTENT_TYPES = {
  ".apk": "application/vnd.android.package-archive",
  ".deb": "application/x-debian-package",
  ".dmg": "application/x-apple-diskimage",
  ".exe": "application/x-msdos-program",
  ".gz": "application/gzip",
  ".yml": "text/yaml",
  ".zip": "application/zip",
};

function resolveAssets(patterns) {
  const assets = new Map();
  for (const pattern of patterns) {
    const files = fs.globSync(pattern).filter((file) => fs.statSync(file).isFile());
    if (files.length === 0) throw new Error(`Pattern '${pattern}' does not match any files.`);
    for (const file of files) {
      const name = path.basename(file);
      if ((assets.get(name) ?? file) !== file) throw new Error(`Two files are named ${name}.`);
      assets.set(name, file);
    }
  }
  if (assets.size === 0) throw new Error("No release files were listed.");
  return assets;
}

// Uploads every file to a draft, then makes it public in one step. Desktop clients update
// connected servers from a release as soon as they see it, so nothing public may be incomplete.
async function publishRelease({
  github,
  context,
  core,
  token,
  release: { channel, tag, target, name, notesFile, previousTag, isPrerelease, files },
  fetch = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const { repo } = context;
  const { repos } = github.rest;
  const prerelease = channel !== "stable" || isPrerelease;
  const assets = resolveAssets(files);

  // For reads and for writes that give the same result twice. Creating a release is neither.
  async function retry(request) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request();
      } catch (error) {
        if (error.status < 500 || attempt === 4) throw error;
        core.warning(`Retrying a GitHub request: ${error.message}`);
        await sleep(attempt * 2_000);
      }
    }
  }

  // GitHub looks up drafts by tag only through GraphQL.
  const findRelease = () =>
    retry(async () => {
      const [published, { repository }] = await Promise.all([
        repos.getReleaseByTag({ ...repo, tag }).catch((error) => {
          if (error.status !== 404) throw error;
        }),
        github.graphql(
          `query ($owner: String!, $repo: String!, $tag: String!) {
          repository(owner: $owner, name: $repo) { release(tagName: $tag) { databaseId } }
        }`,
          { ...repo, tag },
        ),
      ]);
      if (published) return published.data;
      if (!repository.release) return undefined;
      return (await repos.getRelease({ ...repo, release_id: repository.release.databaseId })).data;
    });

  // Never sent twice: a failed request can still have created a draft that lookups do not
  // show yet, and a second one would leave two. A later re-run finds and reuses it.
  async function createDraft(fields) {
    try {
      const request = { retries: 0 };
      return (await repos.createRelease({ ...repo, ...fields, draft: true, request })).data;
    } catch (error) {
      if (error.status < 500) throw error;
      core.warning(`GitHub may not have created the release: ${error.message}`);
      for (let attempt = 1; attempt <= 6; attempt++) {
        await sleep(5_000);
        const created = await findRelease();
        if (created?.draft) return created;
        if (created)
          throw new Error(`${tag} is already public. Run this again to check it.`, {
            cause: error,
          });
      }
      throw error;
    }
  }

  const listAssets = (release_id) =>
    retry(() => github.paginate(repos.listReleaseAssets, { ...repo, release_id, per_page: 100 }));

  const updateRelease = async (fields) =>
    (await retry(() => repos.updateRelease({ ...repo, ...fields }))).data;

  const deleteAssets = (stale) =>
    Promise.all(
      stale.map(({ id }) =>
        retry(() => repos.deleteReleaseAsset({ ...repo, asset_id: id })).catch((error) => {
          if (error.status !== 404) throw error;
        }),
      ),
    );

  async function upload({ id, upload_url }, [assetName, file], limits = UPLOAD_LIMITS_SECONDS) {
    const url = `${upload_url.replace(/\{.*$/, "")}?name=${encodeURIComponent(assetName)}`;
    for (let attempt = 1; ; attempt++) {
      try {
        // A failed attempt can leave a half-uploaded asset that holds the name.
        if (attempt > 1) {
          await deleteAssets((await listAssets(id)).filter((asset) => asset.name === assetName));
        }
        const { size } = fs.statSync(file);
        const response = await fetch(url, {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            // GitHub rejects a chunked upload, which a stream without a length becomes.
            "content-length": String(size),
            "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
          },
          body: fs.createReadStream(file),
          duplex: "half",
          signal: AbortSignal.timeout(limits[attempt - 1] * 1_000),
        });
        if (response.status !== 201) {
          throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
        }
        const asset = await response.json();
        if (asset.state !== "uploaded" || asset.size !== size) {
          throw new Error(`GitHub stored ${asset.size} of ${size} bytes (${asset.state}).`);
        }
        core.info(`Uploaded ${assetName}`);
        return;
      } catch (error) {
        const reason = error.cause?.message ?? error.message;
        if (attempt === limits.length) {
          throw new Error(`Could not upload ${assetName}: ${reason}`, { cause: error });
        }
        core.warning(`Upload of ${assetName} failed, retrying: ${reason}`);
        await sleep(attempt * 2_000);
      }
    }
  }

  // Uploads the extras, then SHA256SUMS without the lines of those that failed.
  async function uploadExtrasThenChecksums(release, extras, checksums) {
    const failed = new Set();
    await Promise.all(
      extras.map((extra) =>
        upload(release, extra, EXTRA_UPLOAD_LIMITS_SECONDS).catch((error) => {
          core.warning(`${error.message} Publishing without it.`);
          failed.add(extra[0]);
          assets.delete(extra[0]);
        }),
      ),
    );
    if (failed.size > 0) {
      const [, file] = checksums;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      fs.writeFileSync(file, lines.filter((line) => !failed.has(line.split(/\s+/)[1])).join("\n"));
      await listAssets(release.id)
        .then((uploaded) => deleteAssets(uploaded.filter(({ name }) => failed.has(name))))
        .catch((error) => core.warning(`Could not remove failed extras: ${error.message}`));
    }
    await upload(release, checksums);
  }

  async function missingAssets(release_id) {
    const uploaded = new Set(
      (await listAssets(release_id))
        .filter((asset) => asset.state === "uploaded")
        .map((asset) => asset.name),
    );
    return [...assets].filter(([assetName]) => !uploaded.has(assetName));
  }

  async function assertComplete(release_id) {
    for (let attempt = 1; ; attempt++) {
      const missing = await missingAssets(release_id);
      if (missing.length === 0) return;
      if (attempt === 5) {
        throw new Error(`${tag} is missing ${missing.map(([assetName]) => assetName).join(", ")}.`);
      }
      await sleep(2_000);
    }
  }

  const found = await findRelease();

  // A public release is never changed: people are downloading its files, and a rebuilt one
  // would not match the checksums already published. Android apps and the extras above may
  // be missing.
  if (found && !found.draft) {
    if (found.target_commitish !== target) {
      throw new Error(`${tag} is already public from ${found.target_commitish}, not ${target}.`);
    }
    const missing = (await missingAssets(found.id)).filter(
      ([name]) => !name.endsWith(".apk") && !isExtra(name),
    );
    if (missing.length > 0) {
      throw new Error(
        `${tag} is already public without ${missing.map(([name]) => name).join(", ")}. Delete the release before running this again.`,
      );
    }
    core.notice(`${tag} was already public and is unchanged.`);
    return;
  }

  const body = fs.existsSync(notesFile)
    ? fs.readFileSync(notesFile, "utf8")
    : (
        await retry(() =>
          repos.generateReleaseNotes({
            ...repo,
            tag_name: tag,
            target_commitish: target,
            previous_tag_name: previousTag || undefined,
          }),
        )
      ).data.body;
  // GitHub rejects a body over 125,000 characters.
  // GITHUB_TOKEN cannot target a commit whose workflow files GitHub finds on no branch it
  // compares, which a branch preview can be. A draft never gets a tag, and its notes name the commit.
  const fields = {
    tag_name: tag,
    target_commitish: channel === "preview" ? undefined : target,
    name,
    body: body.slice(0, 124_999),
    prerelease,
  };
  let draft;
  if (found) {
    core.info(`Reusing draft ${found.id} from an earlier attempt.`);
    draft = await updateRelease({ ...fields, release_id: found.id, draft: true });
    await deleteAssets(await listAssets(found.id));
  } else {
    draft = await createDraft(fields);
  }

  const extras = [...assets].filter(([assetName]) => isExtra(assetName));
  await Promise.all(
    [...assets]
      .filter(([assetName]) => !isExtra(assetName))
      .map((asset) =>
        asset[0] === "SHA256SUMS" && extras.length > 0
          ? uploadExtrasThenChecksums(draft, extras, asset)
          : upload(draft, asset),
      ),
  );
  await assertComplete(draft.id);

  // Previews stay drafts, because a draft has no git tag. releases.atom lists the 10 newest tags,
  // a day's `preview` tags can sort above its `nightly` ones, and older updaters find nightlies
  // only there.
  if (channel !== "stable" && channel !== "nightly") {
    core.info(`${tag} stays a draft: ${draft.html_url}`);
    return;
  }
  const published = await updateRelease({
    release_id: draft.id,
    // GitHub drops a draft's tag when an update leaves it out.
    tag_name: tag,
    target_commitish: target,
    prerelease,
    make_latest: prerelease ? "false" : "true",
    draft: false,
  });
  core.info(`Published ${published.html_url}`);
}

module.exports = { publishRelease };
