const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");

const {
  LEASE_REF,
  SYNC_LEASE_REF,
  SYNC_LEASE_TTL_MS,
  TURN_ENV,
  claimSyncLease,
  land,
  pushChecked,
  releaseSyncLease,
  verifyPush,
  withTurn,
} = require("./landing-turn.cjs");
const { ZERO } = require("./landing-turn.env.testkit.cjs");
const { setup, setupGatedRepo } = require("./landing-turn.repo.testkit.cjs");
const { recordPass } = require("./check-changed-receipt.cjs");

// The pre-push hook is a process of its own, which reads the real clock: a lease taken at LIVE is
// live under it, one taken at LAPSED has expired, and one taken at AHEAD came from a wrong clock.
// oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the hook's own process reads the real clock; nothing times anything.
const LIVE = Date.now();
const LIVE_EXPIRY = new Date(LIVE + SYNC_LEASE_TTL_MS).toISOString();
const LAPSED = Date.parse("2000-01-01T00:00:00Z");
const AHEAD = Date.parse("2999-01-01T00:00:00Z");
const RUN = "sync run";
// A tranche no feature branch holds.
const ELSEWHERE_UPSTREAM = "a".repeat(40);

/** A gated origin, a clone for the sync and one for a feature chat, and helpers to commit and push. */
function leaseFixture() {
  const env = setupGatedRepo();
  const { git, origin, cloneGated, commitChange } = env;
  const sync = cloneGated("sync");
  const feature = cloneGated("feature");
  const originMain = () => git(origin, "rev-parse", "main");
  /** Commits `file` in `dir` with the pass the push gate asks for, and returns the commit. */
  const ready = (dir, file) => {
    commitChange(dir, file, `Change ${file}`);
    return passFor(dir);
  };
  const passFor = (dir) => {
    recordPass(dir, git(dir, "rev-parse", "HEAD^{tree}"), originMain());
    return git(dir, "rev-parse", "HEAD");
  };
  const push = (dir, head) => pushChecked({ cwd: dir, remote: "origin", head });
  const claim = (options) => claimSyncLease({ cwd: sync, remote: "origin", run: RUN, ...options });
  return { ...env, sync, feature, originMain, ready, passFor, push, claim };
}

test("a live sync lease refuses a push that touches a leased path, naming its expiry, and takes a disjoint one", async () => {
  const { root, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    const claimed = claim({
      upstream: ELSEWHERE_UPSTREAM,
      paths: ["contested.txt"],
      now: () => LIVE,
    });
    assert.deepEqual(claimed, { held: true, expiresAt: LIVE_EXPIRY });
    const before = originMain();

    const touching = ready(feature, "contested.txt");
    await assert.rejects(
      push(feature, touching),
      (error) =>
        error.message.includes(LIVE_EXPIRY) &&
        error.message.includes("contested.txt") &&
        /upstream sync/.test(error.message),
    );
    assert.equal(originMain(), before);

    fs.rmSync(path.join(feature, "contested.txt"));
    const disjoint = ready(feature, "disjoint.txt");
    await push(feature, disjoint);
    assert.equal(originMain(), disjoint);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lease expiring further ahead than a fresh one would blocks nothing", async () => {
  const { root, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => AHEAD });
    const head = ready(feature, "contested.txt");
    await push(feature, head);
    assert.equal(originMain(), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a push that moves a leased file away touches it", async () => {
  const { root, git, ready, push, passFor, claim, feature, originMain } = leaseFixture();
  try {
    await push(feature, ready(feature, "old name.txt"));
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["old name.txt"], now: () => LIVE });
    const before = originMain();
    git(feature, "mv", "old name.txt", "new name.txt");
    fs.writeFileSync(
      path.join(feature, "docs", "release-notes.d", "2026-11-27-move.md"),
      "## 2026-11-27 — Move\n\n- Moved a file.\n",
    );
    git(feature, "add", ".");
    git(feature, "commit", "-qm", "move");

    await assert.rejects(push(feature, passFor(feature)), /old name\.txt/);
    assert.equal(originMain(), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an expired sync lease blocks nothing, and the next tranche takes it over", async () => {
  const { root, git, origin, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    claim({
      upstream: ELSEWHERE_UPSTREAM,
      paths: ["contested.txt"],
      blockAll: true,
      now: () => LAPSED,
    });
    const head = ready(feature, "contested.txt");
    await push(feature, head);
    assert.equal(originMain(), head);

    const next = claim({ upstream: "b".repeat(40), paths: [], now: () => LIVE });
    assert.equal(next.held, true);
    const data = JSON.parse(
      git(origin, "show", "-s", "--format=%B", SYNC_LEASE_REF).split("\n")[0],
    );
    // The new tranche inherits nothing from the lapsed one.
    assert.deepEqual([data.upstream, data.paths, data.block_all], ["b".repeat(40), [], false]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the sync's own push, which carries the lease's upstream commit, is taken on a leased path", async () => {
  const { root, git, ready, push, passFor, claim, sync, originMain } = leaseFixture();
  try {
    git(sync, "checkout", "-qb", "upstream-side");
    fs.writeFileSync(path.join(sync, "contested.txt"), "upstream\n");
    git(sync, "add", ".");
    git(sync, "commit", "-qm", "upstream change");
    const upstream = git(sync, "rev-parse", "HEAD");
    git(sync, "checkout", "-q", "main");
    ready(sync, "sync-note.txt");
    git(sync, "merge", "--no-ff", "-q", upstream, "-m", "sync");
    const head = passFor(sync);
    claim({ upstream, paths: ["contested.txt"], blockAll: true, now: () => LIVE });

    await push(sync, head);
    assert.equal(originMain(), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lease that blocks all refuses a disjoint push, through renewals that do not name the flag", async () => {
  const { root, ready, push, claim, feature, originMain } = leaseFixture();
  try {
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: [], blockAll: true, now: () => LIVE });
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => LIVE });
    const before = originMain();
    const head = ready(feature, "disjoint.txt");

    await assert.rejects(
      push(feature, head),
      (error) =>
        error.message.includes(LIVE_EXPIRY) && /every other push to main/.test(error.message),
    );
    assert.equal(originMain(), before);

    claim({
      upstream: ELSEWHERE_UPSTREAM,
      paths: ["contested.txt"],
      blockAll: false,
      now: () => LIVE,
    });
    await push(feature, head);
    assert.equal(originMain(), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("land stops before any check when the sync lease covers its change, and lands once the sync releases it", async () => {
  const { root, ready, claim, sync, feature, originMain } = leaseFixture();
  try {
    claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => LIVE });
    const head = ready(feature, "contested.txt");
    const before = originMain();
    let checks = 0;
    const reports = [];
    const landing = () =>
      land({
        cwd: feature,
        remote: "origin",
        check: () => {
          checks += 1;
          return true;
        },
        report: (text) => reports.push(text),
      });

    const refused = await landing();
    assert.deepEqual(refused, {
      status: "sync-lease",
      head,
      expiresAt: LIVE_EXPIRY,
      paths: ["contested.txt"],
    });
    assert.equal(checks, 0);
    assert.ok(reports.some((text) => text.includes(LIVE_EXPIRY)));
    assert.equal(originMain(), before);

    assert.equal(
      releaseSyncLease({ cwd: sync, remote: "origin", upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    assert.equal((await landing()).status, "landed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a sync lease taken while a lander checks stops it under its turn, which it gives back", async () => {
  const { root, git, origin, ready, claim, feature, originMain } = leaseFixture();
  try {
    ready(feature, "contested.txt");
    const before = originMain();
    const result = await land({
      cwd: feature,
      remote: "origin",
      check: () => {
        claim({ upstream: ELSEWHERE_UPSTREAM, paths: ["contested.txt"], now: () => LIVE });
        return true;
      },
      report: () => {},
    });
    assert.equal(result.status, "sync-lease");
    assert.equal(originMain(), before);
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the sync lease lasts its TTL from the last renewal, and only its own tranche takes or releases it while live", async () => {
  const { root, git, origin, clone, commit } = setup();
  try {
    const sync = clone("sync");
    const feature = clone("feature");
    const base = git(feature, "rev-parse", "HEAD");
    commit(feature, "contested.txt");
    const head = git(feature, "rev-parse", "HEAD");
    const epoch = Date.parse("2026-01-01T00:00:00Z");
    let wall = epoch;
    const claim = (upstream) =>
      claimSyncLease({
        cwd: sync,
        remote: origin,
        upstream,
        run: RUN,
        paths: ["contested.txt"],
        now: () => wall,
      });
    // A feature chat's push, holding main's turn as the hook requires first.
    const gate = () =>
      withTurn({ cwd: feature, remote: origin, now: () => wall }, (turn) =>
        verifyPush({
          cwd: feature,
          remote: origin,
          env: { [TURN_ENV]: turn },
          updates: [
            { localSha: head, remoteRef: "refs/heads/main", remoteSha: base },
            { localSha: ZERO, remoteRef: LEASE_REF },
          ],
          now: () => wall,
        }),
      );

    assert.equal(claim(ELSEWHERE_UPSTREAM).held, true);
    wall = epoch + SYNC_LEASE_TTL_MS / 2;
    const renewed = claim(ELSEWHERE_UPSTREAM);
    assert.equal(renewed.expiresAt, new Date(wall + SYNC_LEASE_TTL_MS).toISOString());
    wall = epoch + SYNC_LEASE_TTL_MS;
    await assert.rejects(gate(), /upstream sync/);
    const held = git(origin, "rev-parse", SYNC_LEASE_REF);
    assert.deepEqual(claim("b".repeat(40)), { held: false, expiresAt: renewed.expiresAt });
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: "b".repeat(40), run: RUN }),
      false,
    );
    assert.equal(git(origin, "rev-parse", SYNC_LEASE_REF), held);

    wall = Date.parse(renewed.expiresAt);
    await gate();
    assert.equal(claim("b".repeat(40)).held, true);
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: "b".repeat(40), run: RUN }),
      true,
    );
    assert.equal(git(origin, "for-each-ref", "--format=%(refname)", SYNC_LEASE_REF), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a renewal reads the lease its clone wrote without fetching it, and fetches one another clone wrote", () => {
  const { root, git, origin, clone } = setup();
  const trace = path.join(root, "git-trace.jsonl");
  try {
    const sync = clone("sync");
    const other = clone("other");
    const claim = (cwd) =>
      claimSyncLease({
        cwd,
        remote: origin,
        upstream: ELSEWHERE_UPSTREAM,
        run: RUN,
        paths: ["contested.txt"],
      });
    claim(sync);
    const own = git(origin, "rev-parse", SYNC_LEASE_REF);
    process.env.GIT_TRACE2_EVENT = trace;

    claim(sync);
    const renewed = git(origin, "rev-parse", SYNC_LEASE_REF);
    claim(other);

    const fetches = fs
      .readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ event, argv }) => event === "start" && argv.includes("fetch"))
      .map(({ argv }) => argv.at(-1));
    assert.deepEqual(
      [own, renewed].map((sha) => fetches.filter((fetched) => fetched === sha).length),
      [0, 1],
    );
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a tranche of thousands of paths fits in the lease", () => {
  const { root, git, origin, clone } = setup();
  try {
    const sync = clone("sync");
    // Past what one command line holds on Windows.
    const paths = Array.from({ length: 3000 }, (_, index) => `apps/server/src/file-${index}.ts`);
    assert.equal(
      claimSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN, paths })
        .held,
      true,
    );
    const [line] = git(origin, "show", "-s", "--format=%B", SYNC_LEASE_REF).split("\n");
    assert.deepEqual(JSON.parse(line).paths, paths);

    // A git that fails before reading more than a pipe holds of them still names its own error.
    assert.equal(
      releaseSyncLease({ cwd: sync, remote: origin, upstream: ELSEWHERE_UPSTREAM, run: RUN }),
      true,
    );
    const broken = clone("broken");
    git(broken, "config", "core.repositoryformatversion", "1");
    git(broken, "config", "extensions.landingTurnTest", "true");
    const upstream = "b".repeat(40);
    const manyMore = Array.from({ length: 20 }, () => paths).flat();
    assert.throws(
      () => claimSyncLease({ cwd: broken, remote: origin, upstream, run: RUN, paths: manyMore }),
      /git commit-tree failed: .*landingturntest/s,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
