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
  target_commitish: "commit",
  draft: true,
  assets: assets.map(([name, state = "uploaded"], index) => ({ id: index + 1, name, state })),
});

// `faults` maps an operation to the failures it returns first. "lost" applies the change anyway.
// The first `hiddenLookups` lookups find nothing, as when GitHub answers from a stale copy.
async function publish(
  t,
  {
    release = {},
    existing = [],
    faults = {},
    hiddenLookups = 0,
    patterns = FILES,
    contents = {},
    notes,
  },
) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "t3-publish-release-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const file of FILES) fs.writeFileSync(path.join(directory, file), file);
  for (const [file, text] of Object.entries(contents)) {
    fs.writeFileSync(path.join(directory, file), text);
  }
  const notesFile = path.join(directory, "release-notes.md");
  if (notes) fs.writeFileSync(notesFile, notes);

  const releases = structuredClone(existing);
  const uploaded = {};
  let nextId = 100;
  let lookups = 0;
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
      if (!found || lookups < hiddenLookups) throw httpError(404);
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
      fail("update", "lost");
      return { data: view(found) };
    },
    listReleaseAssets: async ({ release_id }) => ({ data: byId(release_id).assets }),
    async deleteReleaseAsset({ asset_id }) {
      for (const found of releases) {
        assert.ok(
          found.draft || found.assets.every(({ id }) => id !== asset_id),
          "deleted a public file",
        );
        found.assets = found.assets.filter(({ id }) => id !== asset_id);
      }
    },
  };
  const fetch = async (url, { body, headers }) => {
    const { pathname, searchParams } = new URL(url);
    const found = byId(Number(pathname.slice(1)));
    const name = searchParams.get("name");
    assert.ok(found.draft, "uploaded to a public release");
    let text = "";
    for await (const chunk of body) text += chunk;
    if (found.assets.some((asset) => asset.name === name)) {
      return new Response("exists", { status: 422 });
    }
    const asset = { id: nextId++, name, state: "starter" };
    found.assets.push(asset);
    fail(name, "refused");
    Object.assign(asset, { state: "uploaded", size: Number(headers["content-length"]) });
    uploaded[name] = text;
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
          if (++lookups <= hiddenLookups) return { repository: { release: null } };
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
  return { error, releases, names, uploaded };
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
    const [{ draft, prerelease, make_latest, body, target_commitish }] = releases;
    assert.deepEqual([draft, prerelease, make_latest, body], expected);
    assert.equal(target_commitish, options.release?.channel === "preview" ? undefined : "commit");
    assert.deepEqual(names, [ALL]);
  });
}

test("failed requests are retried without a second release or a missing file", async (t) => {
  const { error, releases, names } = await publish(t, {
    faults: {
      create: ["lost"],
      update: ["lost"],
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

test("an extra that cannot be uploaded is left out of the release and its checksums", async (t) => {
  const contents = {
    SHA256SUMS: "a1  app.dmg\nb2  good.patch\nc3  bad.patch\n",
    "good.patch": "good",
    "bad.patch": "bad",
    "T3-Code-chrome-web-store-1.zip": "store",
  };
  const { error, releases, names, uploaded } = await publish(t, {
    contents,
    patterns: [...FILES, "*.patch", "*.zip"],
    faults: {
      "bad.patch": Array(9).fill("refused"),
      "T3-Code-chrome-web-store-1.zip": Array(9).fill("refused"),
    },
  });
  assert.ifError(error);
  assert.equal(releases[0].draft, false);
  assert.deepEqual(names, [[...ALL, "good.patch"].sort()]);
  assert.equal(uploaded.SHA256SUMS, "a1  app.dmg\nb2  good.patch\n");
});

test("a re-run replaces everything on the draft an earlier attempt left", async (t) => {
  const existing = [draftWith(["app.dmg"], ["SHA256SUMS", "starter"], ["old.apk"])];
  const { error, releases, names } = await publish(t, { existing });
  assert.ifError(error);
  assert.deepEqual([releases[0].id, releases[0].draft], [1, false]);
  assert.deepEqual(names, [ALL]);
  assert.ok(releases[0].assets.every(({ id }) => id >= 100));
});

test("a lost create is never sent again", async (t) => {
  const seen = await publish(t, { faults: { create: ["lost"] }, hiddenLookups: 4 });
  assert.ifError(seen.error);
  assert.deepEqual(
    seen.releases.map(({ draft }) => draft),
    [false],
  );

  const unseen = await publish(t, { faults: { create: ["lost"] }, hiddenLookups: 99 });
  assert.match(unseen.error.message, /HTTP 502/);
  assert.deepEqual(
    unseen.releases.map(({ draft }) => draft),
    [true],
  );
});

test("a public release that appears after a lost create is left alone", async (t) => {
  const published = { ...draftWith(...FILES.map((name) => [name])), draft: false };
  const { error, releases } = await publish(t, {
    existing: [published],
    faults: { create: ["refused"] },
    hiddenLookups: 1,
  });
  assert.match(error.message, /already public/);
  assert.deepEqual(releases, [published]);
});

for (const [title, { assets = ["app.dmg", "nightly.yml", "SHA256SUMS"], ...options }, error] of [
  ["a complete public release is left alone", {}, undefined],
  [
    "one without the store package is left alone",
    {
      contents: { "T3-Code-chrome-web-store-1.zip": "store" },
      patterns: [...FILES, "*.zip"],
    },
    undefined,
  ],
  ["an incomplete one is an error", { assets: ["app.dmg"] }, /without nightly\.yml, SHA256SUMS/],
  ["one from another commit is an error", { release: { target: "other" } }, /already public from/],
]) {
  test(`re-run of a public release: ${title}`, async (t) => {
    const published = {
      ...draftWith(...assets.map((name) => [name])),
      draft: false,
      body: "Edited",
    };
    const result = await publish(t, { ...options, existing: [published], notes: "Notes" });
    if (error) assert.match(result.error.message, error);
    else assert.ifError(result.error);
    assert.deepEqual(result.releases, [published]);
  });
}

test("a listed file that was not built stops the release before it is created", async (t) => {
  const { error, releases } = await publish(t, { patterns: [...FILES, "*.exe"] });
  assert.match(error.message, /\*\.exe' does not match any files/);
  assert.deepEqual(releases, []);
});
