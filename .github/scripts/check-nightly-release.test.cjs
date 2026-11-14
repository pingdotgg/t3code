const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertCommitOnDefaultBranch,
  assertReleaseSource,
  assertNightlyOrder,
  shouldReleaseNightly,
} = require("./check-nightly-release.cjs");

const now = Date.parse("2026-09-05T12:00:00Z");
const hour = 60 * 60 * 1000;
const nightly = (hoursAgo, overrides = {}) => ({
  tagName: "v1.0.1-nightly.20260905.123",
  isDraft: false,
  publishedAt: new Date(now - hoursAgo * hour).toISOString(),
  ...overrides,
});

function releaseSourceFixture({
  comparisonStatus = "ahead",
  eventName = "workflow_dispatch",
  ref = "refs/heads/main",
  sha = "candidate",
} = {}) {
  const calls = [];
  return {
    calls,
    options: {
      context: {
        eventName,
        payload: { repository: { default_branch: "main" } },
        ref,
        repo: { owner: "example", repo: "app" },
        sha,
      },
      github: {
        rest: {
          repos: {
            async compareCommitsWithBasehead(params) {
              calls.push(params);
              return { data: { status: comparisonStatus } };
            },
          },
        },
      },
    },
  };
}

test("allows preview releases from any branch without consulting main", async () => {
  const { options, calls } = releaseSourceFixture({ ref: "refs/heads/feature" });
  await assertReleaseSource({ ...options, releaseChannel: "preview" });
  assert.equal(calls.length, 0);
});

for (const releaseChannel of ["stable", "nightly"]) {
  test(`rejects a manual ${releaseChannel} release from a feature branch`, async () => {
    const { options, calls } = releaseSourceFixture({ ref: "refs/heads/feature" });
    await assert.rejects(
      assertReleaseSource({ ...options, releaseChannel }),
      new RegExp(`${releaseChannel} releases must be dispatched from main`),
    );
    assert.equal(calls.length, 0);
  });
}

for (const comparisonStatus of ["behind", "diverged"]) {
  test(`rejects a release commit that is ${comparisonStatus} from main`, async () => {
    const { options } = releaseSourceFixture({ comparisonStatus, eventName: "push" });
    await assert.rejects(
      assertCommitOnDefaultBranch({ ...options, sha: "release-commit" }),
      new RegExp(`not contained in main \\(${comparisonStatus}\\)`),
    );
  });
}

// `pages` holds the GraphQL release pages; `releases` is shorthand for one page.
function fixture({
  releases = [nightly(7)],
  pages = [releases],
  comparisonStatus = "ahead",
  trees = {},
} = {}) {
  const calls = [];
  const cursors = [];
  const warnings = [];
  return {
    calls,
    cursors,
    warnings,
    options: {
      now,
      context: { repo: { owner: "example", repo: "app" }, sha: "new" },
      core: {
        info() {},
        warning(message) {
          warnings.push(message);
        },
      },
      github: {
        rest: {
          repos: {
            async getCommit({ ref }) {
              return { data: { sha: ref, commit: { tree: { sha: trees[ref] ?? ref } } } };
            },
            async compareCommitsWithBasehead(params) {
              calls.push(params);
              return { data: { status: comparisonStatus } };
            },
          },
        },
        async graphql(_query, { owner, repo, cursor }) {
          assert.deepEqual({ owner, repo }, { owner: "example", repo: "app" });
          cursors.push(cursor);
          const index = cursor === null ? 0 : Number(cursor);
          const hasNextPage = index + 1 < pages.length;
          return {
            repository: {
              releases: {
                nodes: pages[index],
                pageInfo: { hasNextPage, endCursor: hasNextPage ? String(index + 1) : null },
              },
            },
          };
        },
      },
    },
  };
}

test("releases the first nightly when no nightly is published", async () => {
  const { options } = fixture({
    releases: [nightly(0, { tagName: "v1.0.0" }), nightly(0, { isDraft: true })],
  });
  assert.equal(await shouldReleaseNightly(options), true);
});

test("uses publication time, not release order or the tagged commit date", async () => {
  const { options } = fixture({
    releases: [nightly(10), nightly(1, { tagName: "v1.0.1-nightly.20260905.99" })],
  });
  assert.equal(await shouldReleaseNightly(options), false);
});

test("a recent retry of an older nightly still starts the six-hour gap", async () => {
  const { options } = fixture({
    releases: [nightly(10), nightly(1, { tagName: "v1.0.1-nightly.20260905.99" })],
  });
  assert.equal(await shouldReleaseNightly(options), false);
});

test("the six-hour gap ends exactly six hours after publication", async () => {
  const atBoundary = fixture({ releases: [nightly(6)] });
  assert.equal(await shouldReleaseNightly(atBoundary.options), true);
  const justInside = fixture({ releases: [nightly(6 - 1 / 3_600_000)] });
  assert.equal(await shouldReleaseNightly(justInside.options), false);
  assert.equal(justInside.calls.length, 0);
});

test("stops reading releases once a nightly inside the gap is seen", async () => {
  const { options, cursors } = fixture({ pages: [[nightly(10), nightly(2)], [nightly(30)]] });
  assert.equal(await shouldReleaseNightly(options), false);
  assert.deepEqual(cursors, [null]);
});

test("reads every page when no nightly seen so far settles the gap", async () => {
  const { options, cursors, calls } = fixture({
    pages: [
      [nightly(10), nightly(0, { tagName: "v1.0.0" })],
      [nightly(1, { tagName: "v1.0.1-nightly.20260905.88" })],
    ],
  });
  assert.equal(await shouldReleaseNightly(options), false);
  assert.deepEqual(cursors, [null, "1"]);
  assert.equal(calls.length, 0);
});

test("compares against the newest nightly across pages once the gap has passed", async () => {
  const { options, calls } = fixture({
    pages: [[nightly(8, { tagName: "v1.0.1-nightly.20260905.99" })], [nightly(10)]],
  });
  assert.equal(await shouldReleaseNightly(options), true);
  assert.deepEqual(
    calls.map((call) => call.basehead),
    ["v1.0.1-nightly.20260905.123...new"],
  );
});

test("ignores stable releases and drafts when checking the gap", async () => {
  const { options } = fixture({
    releases: [nightly(0, { tagName: "v1.0.0" }), nightly(0, { isDraft: true }), nightly(7)],
  });
  assert.equal(await shouldReleaseNightly(options), true);
});

test("fails instead of releasing when GitHub cannot supply release state", async () => {
  const { options } = fixture();
  options.github.graphql = async () => {
    throw new Error("GitHub unavailable");
  };
  await assert.rejects(shouldReleaseNightly(options), /GitHub unavailable/);
});

test("skips a candidate commit that is behind the last nightly, with a warning", async () => {
  const { options, warnings } = fixture({ comparisonStatus: "behind" });
  assert.equal(await shouldReleaseNightly(options), false);
  assert.equal(warnings.length, 1);
});

test("releases a diverged candidate whose tree differs from the last nightly", async () => {
  const { options, warnings } = fixture({
    comparisonStatus: "diverged",
    trees: { "v1.0.1-nightly.20260905.123": "old-tree", new: "new-tree" },
  });
  assert.equal(await shouldReleaseNightly(options), true);
  assert.equal(warnings.length, 1);
});

test("skips a diverged candidate whose tree matches the last nightly", async () => {
  const { options } = fixture({
    comparisonStatus: "diverged",
    trees: { "v1.0.1-nightly.20260905.123": "same", new: "same" },
  });
  assert.equal(await shouldReleaseNightly(options), false);
});

const { resolveLatestNightlyCommit } = require("./check-nightly-release.cjs");

function nightlyCommitFixture({ releases, pages, commitSha = "abc123", offMain = [] }) {
  const refs = [];
  const { options, warnings } = fixture({ releases, pages });
  options.context.payload = { repository: { default_branch: "main" } };
  options.github.rest.repos.getCommit = async ({ ref }) => {
    refs.push(ref);
    return { data: { sha: offMain.includes(ref) ? `off-${ref}` : commitSha } };
  };
  options.github.rest.repos.compareCommitsWithBasehead = async ({ basehead }) => ({
    data: { status: basehead.startsWith("off-") ? "diverged" : "ahead" },
  });
  return { options, refs, warnings };
}

test("stable releases resolve the commit of the newest published nightly", async () => {
  const { options, refs } = nightlyCommitFixture({
    releases: [
      nightly(10, { tagName: "v1.0.1-nightly.20260905.100" }),
      nightly(1, { tagName: "v1.0.1-nightly.20260905.123" }),
      nightly(0, { tagName: "v1.0.0" }),
      nightly(0, { isDraft: true, tagName: "v1.0.1-nightly.20260905.999" }),
    ],
    commitSha: "deadbeef",
  });
  assert.deepEqual(await resolveLatestNightlyCommit(options), {
    tag: "v1.0.1-nightly.20260905.123",
    sha: "deadbeef",
    version: "1.0.1",
  });
  assert.deepEqual(refs, ["v1.0.1-nightly.20260905.123"]);
});
test("update feed check reads the pointer again after a stray error status", async () => {
  const options = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    // `Response` refuses a status above 599, which GitHub has sent.
    pointer: [{ ok: false, status: 618 }, Response.json({ tag_name: NEWEST })],
  });
  const { pointerTag } = await readNightlyUpdateFeed(options);
  assert.equal(pointerTag, NEWEST);
  assert.deepEqual(options.sleeps, [10_000]);
});


test("stable releases derive the version from legacy nightly tags", async () => {
  const { options } = nightlyCommitFixture({
    releases: [nightly(1, { tagName: "nightly-v0.9.0-nightly.20260905.5" })],
  });
  assert.equal((await resolveLatestNightlyCommit(options)).version, "0.9.0");
});

test("stable releases read every page, even after a recent nightly", async () => {
  const { options, refs } = nightlyCommitFixture({
    pages: [
      [nightly(2, { tagName: "v1.0.1-nightly.20260905.100" })],
      [nightly(1, { tagName: "v1.0.1-nightly.20260905.123" })],
    ],
  });
  assert.equal((await resolveLatestNightlyCommit(options)).tag, "v1.0.1-nightly.20260905.123");
  assert.deepEqual(refs, ["v1.0.1-nightly.20260905.123"]);
});

test("stable releases fail when no nightly is published", async () => {
  const { options } = nightlyCommitFixture({ releases: [nightly(1, { tagName: "v1.0.0" })] });
  await assert.rejects(resolveLatestNightlyCommit(options), /No published nightly found/);
});

const { readNightlyPointer, readNightlyUpdateFeed } = require("./check-nightly-release.cjs");

// GitHub percent-encodes tag names in the feed, and any tag in the repository takes a slot.
const atomEntry = (tag) =>
  `<entry><link rel="alternate" type="text/html" href="https://github.com/example/app/releases/tag/${encodeURIComponent(tag)}"/></entry>`;
const atomFeed = (tags) => new Response(`<feed>${tags.map(atomEntry).join("")}</feed>`);
const NEWEST = "v1.0.1-nightly.20260905.123";
const OLDER = "v1.0.1-nightly.20260905.100";

test("an older run cannot replace a shipped nightly, even on a different day", async () => {
  const { options } = fixture();
  await assert.rejects(
    assertNightlyOrder({ ...options, tag: "v1.0.1-nightly.20260906.100" }),
    /A newer nightly already shipped/,
  );
  await assertNightlyOrder({ ...options, tag: NEWEST });

  const inverted = fixture({
    releases: [
      nightly(2, { tagName: NEWEST }),
      nightly(1, { tagName: "v1.0.1-nightly.20260906.100" }),
    ],
  });
  await assert.rejects(
    assertNightlyOrder({ ...inverted.options, tag: "v1.0.1-nightly.20260907.110" }),
    new RegExp(`A newer nightly already shipped: ${NEWEST}`),
  );
  await assertNightlyOrder({ ...inverted.options, tag: "v1.0.1-nightly.20260907.124" });
});

// `feed` is one response for every read, or a list read in order whose last entry repeats.
function updateFeedFixture({ feed, pointer }) {
  const { options } = fixture({
    releases: [
      nightly(1),
      nightly(0, { tagName: OLDER }),
      nightly(0, { tagName: "v1.0.2-preview.1" }),
    ],
  });
  const pointers = [pointer].flat();
  options.fetch = async (url) => {
    if (url === "https://github.com/example/app/releases.atom") return feed;
    assert.equal(url, "https://github.com/example/app/releases/download/update-feed/nightly.json");
    const response = pointers.length > 1 ? pointers.shift() : pointers[0];
    return response instanceof Response ? response.clone() : response;
  };
  options.sleeps = [];
  options.sleep = async (ms) => void options.sleeps.push(ms);
  return options;
}

test("pointer verification retries until the repaired tag is served and fails if it stays stale", async () => {
  const recovered = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    // Release 6055 still served the replaced asset 20s after the upload.
    pointer: [
      ...Array(5).fill(Response.json({ tag_name: OLDER })),
      Response.json({ tag_name: NEWEST }),
    ],
  });
  assert.equal(await readNightlyPointer({ ...recovered, expectedTag: NEWEST }), NEWEST);
  assert.deepEqual(recovered.sleeps, Array(5).fill(10_000));

  const stuck = updateFeedFixture({
    feed: atomFeed([NEWEST]),
    pointer: Response.json({ tag_name: OLDER }),
  });
  await assert.rejects(
    readNightlyPointer({ ...stuck, expectedTag: NEWEST }),
    new RegExp(`Expected nightly\\.json to offer ${NEWEST}, got ${OLDER}`),
  );
  assert.deepEqual(stuck.sleeps, Array(17).fill(10_000));
});

const missing = () => new Response("Not Found", { status: 404 });
// HTTP 200, then the connection drops before the body arrives.
const brokenBody = () =>
  new Response(new ReadableStream({ start: (controller) => controller.error(new Error("reset")) }));
for (const [name, { feed, pointer }, expected] of [
  [
    "a nightly crowded out of the feed and a missing pointer",
    { feed: atomFeed(["v1.0.2-preview.1", "mobile-android-build/2.3.0/abc"]), pointer: missing() },
    { pointerTag: undefined, feedNightly: undefined },
  ],
  [
    "the first nightly in the feed, which is the one older installs take",
    { feed: atomFeed(["update-feed", OLDER, NEWEST]), pointer: Response.json({ tag_name: OLDER }) },
    { pointerTag: OLDER, feedNightly: OLDER },
  ],
  [
    "a malformed pointer as stale and an unreadable feed as naming nothing",
    { feed: new Response("", { status: 503 }), pointer: Response.json(null) },
    { pointerTag: undefined, feedNightly: undefined, unreadable: true },
  ],
  [
    "an HTML page with release links as an unreadable feed",
    {
      feed: new Response(
        `<html><feedback-form></feedback-form><a href="/example/app/releases/tag/${OLDER}">x</a></html>`,
      ),
      pointer: Response.json({ tag_name: NEWEST }),
    },
    { pointerTag: NEWEST, feedNightly: undefined, unreadable: true },
  ],
  [
    "the pointer when the feed's body fails to arrive",
    { feed: brokenBody(), pointer: Response.json({ tag_name: NEWEST }) },
    { pointerTag: NEWEST, feedNightly: undefined, unreadable: true },
  ],
]) {
  test(`update feed check reports ${name}`, async () => {
    const { tag, pointerTag, feedNightly, feedTags } = await readNightlyUpdateFeed(
      updateFeedFixture({ feed, pointer }),
    );
    const { unreadable = false, ...named } = expected;
    assert.deepEqual({ tag, pointerTag, feedNightly }, { tag: NEWEST, ...named });
    assert.equal(feedTags === undefined, unreadable);
  });
}

for (const [name, pointer, error] of [
  ["answers with an error", () => new Response("", { status: 503 }), /pointer answered HTTP 503/],
  ["drops the connection", brokenBody, /reset/],
]) {
  test(`update feed check does not call a pointer stale when GitHub ${name}`, async () => {
    const options = updateFeedFixture({ feed: atomFeed([NEWEST]), pointer: pointer() });
    await assert.rejects(readNightlyUpdateFeed(options), error);
  });
}

test("stable releases fall back to the newest nightly that is on the default branch", async () => {
  const newest = "v1.0.1-nightly.20260905.123";
  const { options, warnings } = nightlyCommitFixture({
    releases: [
      nightly(1, { tagName: newest }),
      nightly(10, { tagName: "v1.0.1-nightly.20260905.100" }),
    ],
    offMain: [newest],
  });
  assert.equal((await resolveLatestNightlyCommit(options)).tag, "v1.0.1-nightly.20260905.100");
  assert.equal(warnings.length, 1);
});

test("stable releases fail loudly when no nightly is on the default branch", async () => {
  const tag = "v1.0.1-nightly.20260905.123";
  const { options } = nightlyCommitFixture({
    releases: [nightly(1, { tagName: tag })],
    offMain: [tag],
  });
  await assert.rejects(
    resolveLatestNightlyCommit(options),
    /No published nightly is contained in main/,
  );
});
