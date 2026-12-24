const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { publishRelease } = require("./publish-release.cjs");

const FILES = ["app.dmg", "nightly.yml", "SHA256SUMS"];
const tag = "v1.0.1-nightly.20260905.123";
const nightly = {
  channel: "nightly",
  tag,
  target: "commit",
  name: "Nightly",
  previousTag: "v1.0.1-nightly.20260905.122",
  isPrerelease: true,
};
const draftWith = (...assets) => ({
  id: 1,
  tag_name: tag,
  draft: true,
  assets: assets.map(([name, state = "uploaded"], index) => ({ id: index + 1, name, state })),
});

// `faults` maps an operation to the failures it returns first. "lost" applies the change anyway.
async function publish(t, { release = {}, existing = [], faults = {}, patterns = FILES, notes }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "t3-publish-release-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const file of FILES) fs.writeFileSync(path.join(directory, file), file);
  const notesFile = path.join(directory, "release-notes.md");
  if (notes) fs.writeFileSync(notesFile, notes);

  const releases = structuredClone(existing);
  let nextId = 100;
  const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });
  const fail = (operation, when) => {
    if (faults[operation]?.[0] !== when) return;
    faults[operation].shift();
    throw httpError(502);
  };
  const byId = (id) => releases.find((candidate) => candidate.id === id);
  const view = (found) => ({ ...found, upload_url: `https://uploads.test/${found.id}{?name}` });
  const assertPublicIsComplete = () => {
    for (const { draft, assets } of releases) {
      if (draft) continue;
      const uploaded = assets.filter(({ state }) => state === "uploaded").map(({ name }) => name);
      assert.deepEqual(
        FILES.filter((file) => !uploaded.includes(file)),
        [],
        "public without every file",
      );
    }
  };
  const repos = {
    async getReleaseByTag(params) {
      const found = releases.find((r) => !r.draft && r.tag_name === params.tag);
      if (!found) throw httpError(404);
      return { data: view(found) };
    },
    getRelease: async ({ release_id }) => ({ data: view(byId(release_id)) }),
    generateReleaseNotes: async ({ previous_tag_name }) => ({
      data: { body: `Generated since ${previous_tag_name}` },
    }),
    async createRelease({ owner: _owner, repo: _repo, request, ...fields }) {
      assert.equal(request.retries, 0, "a retried create can leave two drafts");
      fail("create", "refused");
      const created = { id: nextId++, assets: [], ...fields };
      releases.push(created);
      fail("create", "lost");
      return { data: view(created) };
    },
    async updateRelease({ owner: _owner, repo: _repo, release_id, ...fields }) {
      const found = byId(release_id);
      assert.ok(fields.tag_name, "an update without a tag drops the draft's tag");
      assert.ok(found.draft || !fields.draft, "a public release went back to draft");
      Object.assign(found, fields);
      assertPublicIsComplete();
      return { data: view(found) };
    },
    listReleaseAssets: async ({ release_id }) => ({ data: byId(release_id).assets }),
    async deleteReleaseAsset({ asset_id }) {
      for (const found of releases) {
        found.assets = found.assets.filter(({ id }) => id !== asset_id);
      }
    },
  };
  const fetch = async (url, { body, headers }) => {
    const { pathname, searchParams } = new URL(url);
    const found = byId(Number(pathname.slice(1)));
    const name = searchParams.get("name");
    for await (const _chunk of body);
    if (found.assets.some((asset) => asset.name === name)) {
      return new Response("exists", { status: 422 });
    }
    const asset = { id: nextId++, name, state: "starter" };
    found.assets.push(asset);
    fail(name, "refused");
    Object.assign(asset, { state: "uploaded", size: Number(headers["content-length"]) });
    fail(name, "lost");
    return Response.json(asset, { status: 201 });
  };

  let error;
  try {
    await publishRelease({
      github: {
        rest: { repos },
        paginate: async (list, params) => (await list(params)).data,
        graphql: async (_query, params) => {
          const found = releases.find((r) => r.tag_name === params.tag);
          return { repository: { release: found ? { databaseId: found.id } : null } };
        },
      },
      context: { repo: { owner: "example", repo: "app" } },
      core: { info() {}, notice() {}, warning() {} },
      token: "token",
      fetch,
      sleep: async () => {},
      release: {
        ...nightly,
        ...release,
        notesFile,
        files: patterns.map((pattern) => path.join(directory, pattern)),
      },
    });
  } catch (caught) {
    error = caught;
  }
  const names = releases.map(({ assets }) => assets.map(({ name }) => name).sort());
  return { error, releases, names };
}

const ALL = [...FILES].sort();

for (const [title, options, expected] of [
  ["a nightly is public and never latest", { notes: "Notes" }, [false, true, "false", "Notes"]],
  [
    "a stable release is latest, with GitHub's notes when none were written",
    { release: { channel: "stable", isPrerelease: false } },
    [false, false, "true", `Generated since ${nightly.previousTag}`],
  ],
  [
    "a first release has no previous tag",
    { release: { channel: "stable", isPrerelease: false, previousTag: "" } },
    [false, false, "true", "Generated since undefined"],
  ],
  [
    "a preview stays a draft",
    { release: { channel: "preview" }, notes: "Warning" },
    [true, true, undefined, "Warning"],
  ],
]) {
  test(title, async (t) => {
    const { error, releases, names } = await publish(t, options);
    assert.ifError(error);
    const [{ draft, prerelease, make_latest, body }] = releases;
    assert.deepEqual([draft, prerelease, make_latest, body], expected);
    assert.deepEqual(names, [ALL]);
  });
}

test("failed requests are retried without a second release or a missing file", async (t) => {
  const { error, releases, names } = await publish(t, {
    faults: {
      create: ["lost"],
      "app.dmg": ["refused", "refused"],
      SHA256SUMS: ["lost"],
    },
  });
  assert.ifError(error);
  assert.equal(releases[0].draft, false);
  assert.deepEqual(names, [ALL]);
});

test("a release stays a draft when a file cannot be uploaded", async (t) => {
  const { error, releases } = await publish(t, { faults: { "app.dmg": Array(9).fill("refused") } });
  assert.match(error.message, /Could not upload app\.dmg/);
  assert.deepEqual(
    releases.map(({ draft }) => draft),
    [true],
  );
});

test("a re-run replaces everything on the draft an earlier attempt left", async (t) => {
  const existing = [draftWith(["app.dmg"], ["SHA256SUMS", "starter"], ["old.apk"])];
  const { error, releases, names } = await publish(t, { existing });
  assert.ifError(error);
  assert.deepEqual([releases[0].id, releases[0].draft], [1, false]);
  assert.deepEqual(names, [ALL]);
  assert.ok(releases[0].assets.every(({ id }) => id >= 100));
});

test("a re-run of a public release adds what is missing and keeps the rest", async (t) => {
  const published = { ...draftWith(["app.dmg"], ["SHA256SUMS"]), draft: false, body: "Edited" };
  const { error, releases, names } = await publish(t, { existing: [published], notes: "Notes" });
  assert.ifError(error);
  assert.deepEqual([releases[0].draft, releases[0].body], [false, "Edited"]);
  assert.deepEqual(names, [ALL]);
  assert.deepEqual(
    releases[0].assets.slice(0, 2).map(({ id }) => id),
    [1, 2],
  );
});

test("a listed file that was not built stops the release before it is created", async (t) => {
  const { error, releases } = await publish(t, { patterns: [...FILES, "*.exe"] });
  assert.match(error.message, /\*\.exe' does not match any files/);
  assert.deepEqual(releases, []);
});
