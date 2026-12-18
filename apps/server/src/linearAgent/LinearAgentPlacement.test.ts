import { assert, it } from "@effect/vitest";

import {
  cloneDestination,
  isCandidateLink,
  parseWorkerIds,
  pickMachine,
  projectRepositoryKey,
  repositoryKey,
} from "./LinearAgentPlacement.ts";

const a = { environmentId: "env-a", label: "A" };
const b = { environmentId: "env-b", label: "B" };

const counts = (entries: ReadonlyArray<readonly [string | null, number]>) => new Map(entries);

it("picks the machine with the fewest active sessions", () => {
  assert.strictEqual(
    pickMachine({
      machines: [a, b],
      counts: counts([
        [null, 3],
        ["env-a", 2],
        ["env-b", 1],
      ]),
    }),
    b,
  );
});

it("keeps a tie on this machine, then on the earlier machine of the setting", () => {
  assert.isNull(pickMachine({ machines: [a, b], counts: counts([]) }));
  assert.isNull(
    pickMachine({
      machines: [a],
      counts: counts([
        [null, 1],
        ["env-a", 1],
      ]),
    }),
  );
  assert.strictEqual(
    pickMachine({
      machines: [a, b],
      counts: counts([
        [null, 2],
        ["env-a", 1],
        ["env-b", 1],
      ]),
    }),
    a,
  );
  assert.strictEqual(pickMachine({ machines: [b, a], counts: counts([[null, 1]]) }), b);
});

it("runs here when no machine is a candidate", () => {
  assert.isNull(pickMachine({ machines: [], counts: counts([[null, 9]]) }));
});

it("takes only reachable full-access links", () => {
  assert.isTrue(isCandidateLink({ status: "reachable", access: "full-access" }));
  assert.isFalse(isCandidateLink({ status: "reachable", access: "auto" }));
  assert.isFalse(isCandidateLink({ status: "unreachable", access: "full-access" }));
  assert.isFalse(isCandidateLink({ status: "expired", access: "full-access" }));
});

it("clones to the same home-relative path, else to the repository name", () => {
  assert.strictEqual(
    cloneDestination({
      folder: "/Users/me/code/j4code",
      home: "/Users/me",
      repository: "acme/j4code",
    }),
    "~/code/j4code",
  );
  assert.strictEqual(
    cloneDestination({ folder: "/srv/work/j4code", home: "/Users/me", repository: "acme/j4code" }),
    "~/j4code",
  );
  // A sibling that only shares the home's prefix is not under it.
  assert.strictEqual(
    cloneDestination({
      folder: "/Users/meow/j4code",
      home: "/Users/me",
      repository: "acme/j4code",
    }),
    "~/j4code",
  );
});

it("matches a repository by host, owner and name regardless of case", () => {
  const key = repositoryKey("GitHub.com", "Acme/J4Code");
  assert.strictEqual(
    projectRepositoryKey({
      repositoryIdentity: {
        owner: "acme",
        name: "j4code",
        webUrl: "https://github.com/acme/j4code",
        locator: { remoteUrl: "git@github.com:acme/j4code.git" },
      },
    }),
    key,
  );
  assert.strictEqual(
    projectRepositoryKey({
      repositoryIdentity: {
        owner: "acme",
        name: "j4code",
        locator: { remoteUrl: "git@github.com:acme/j4code.git" },
      },
    }),
    key,
  );
  assert.isNull(projectRepositoryKey({ repositoryIdentity: null }));
});

it("reads the stored setting leniently", () => {
  assert.deepStrictEqual(parseWorkerIds(null), []);
  assert.deepStrictEqual(parseWorkerIds("not json"), []);
  assert.deepStrictEqual(parseWorkerIds('["a","","b","a"]'), ["a", "b"]);
});
