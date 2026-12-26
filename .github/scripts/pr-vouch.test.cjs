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
