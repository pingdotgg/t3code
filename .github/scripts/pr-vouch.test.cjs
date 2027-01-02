const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const workflow = readFileSync(join(__dirname, "../workflows/pr-vouch.yml"), "utf8");
const step = workflow.match(
  /- id: collect\n[\s\S]*?          script: \|\n((?:            .*\n|\n)+)/,
);
assert.ok(step, "Could not find the collect step");
const AsyncFunction = (async () => {}).constructor;
const collect = new AsyncFunction("context", "github", "core", step[1]);

test("a trust-list push stays within GitHub's 256-job matrix limit", async () => {
  const pulls = Array.from({ length: 257 }, (_, index) => ({
    number: index + 1,
    user: { login: `author-${index + 1}` },
  }));
  const outputs = {};
  await collect(
    { eventName: "push", repo: { owner: "pingdotgg", repo: "t3code" }, payload: {} },
    { paginate: async () => pulls, rest: { pulls: { list: () => {} } } },
    { setOutput: (name, value) => (outputs[name] = value) },
  );
  const jobs = JSON.parse(outputs.targets).length;
  assert.ok(jobs <= 256, `the label matrix has ${jobs} jobs`);
});

test("a trust-list push selects the open PRs of every author whose line changed", async (t) => {
  const logins = ["Added", "removed", "denounced", "unchanged", "added"];
  const pulls = logins.map((login, index) => ({ number: index + 1, user: { login } }));
  process.env.CHANGED_TRUST_LINES =
    "# unchanged\n-github:Denounced spam from unchanged\n\tgithub:added\ngithub:Removed";
  t.after(() => delete process.env.CHANGED_TRUST_LINES);
  const outputs = {};
  await collect(
    { eventName: "push", repo: { owner: "pingdotgg", repo: "t3code" }, payload: {} },
    { paginate: async () => pulls, rest: { pulls: { list: () => {} } } },
    { setOutput: (name, value) => (outputs[name] = value) },
  );
  assert.deepEqual(
    JSON.parse(outputs.targets).map((target) => target.number),
    [1, 2, 3, 5],
  );
});
