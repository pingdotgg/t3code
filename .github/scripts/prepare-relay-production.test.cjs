const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { validateProductionConfig } = require("./prepare-relay-production.cjs");

const env = {
  CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
  OPENCONNECT_WORKER_NAME: "example-production",
  OPENCONNECT_D1_DATABASE_ID: "01234567-0011-2233-4455-667788990011",
  OPENCONNECT_RELAY_ORIGIN: "https://relay.example.test",
};

const config = {
  account_id: env.CLOUDFLARE_ACCOUNT_ID,
  name: env.OPENCONNECT_WORKER_NAME,
  main: "src/worker.ts",
  workers_dev: false,
  preview_urls: false,
  d1_databases: [
    {
      binding: "INDEX_DB",
      database_name: "example-db",
      database_id: env.OPENCONNECT_D1_DATABASE_ID,
      migrations_dir: "migrations/d1",
    },
  ],
  vars: {
    OPENCONNECT_RELAY_ORIGIN: env.OPENCONNECT_RELAY_ORIGIN,
    OPENCONNECT_ENV_DOMAIN: "environments.example.test",
    OPENCONNECT_RELEASE_VERSION: "old",
  },
  routes: ["relay.example.test/*", "*.environments.example.test/*"],
  durable_objects: {
    bindings: [
      { name: "USER_VAULT", class_name: "UserVaultDO" },
      { name: "ENV_EDGE", class_name: "EnvironmentEdgeDO" },
    ],
  },
  ratelimits: [
    { name: "AUTH_RATE_LIMITER", namespace_id: "1", simple: { limit: 20, period: 60 } },
    { name: "TOKEN_RATE_LIMITER", namespace_id: "2", simple: { limit: 120, period: 60 } },
  ],
};

test("production config pins the D1 destination and the checked-out release version", () => {
  const verified = validateProductionConfig(config, env, "1.2.3");
  assert.equal(verified.vars.OPENCONNECT_RELEASE_VERSION, "1.2.3");
  assert.equal(verified.d1_databases[0].database_id, env.OPENCONNECT_D1_DATABASE_ID);
});

test("production config rejects unsafe targets or credentials before remote writes", () => {
  for (const patch of [
    { account_id: "deadbeef" },
    { name: "staging" },
    { env: { staging: {} } },
    { workers_dev: true },
    { d1_databases: [{ ...config.d1_databases[0], database_id: "REPLACE_WITH_D1_DATABASE_ID" }] },
    { d1_databases: [{ ...config.d1_databases[0], migrations_dir: "migrations/staging" }] },
    { routes: ["relay.example.test/*", "*.staging.example.test/*"] },
    { vars: { ...config.vars, GITHUB_CLIENT_SECRET: "fixture" } },
    { ratelimits: [{ name: "AUTH_RATE_LIMITER", namespace_id: "1" }] },
    { build: { command: "fixture" } },
    {
      durable_objects: {
        bindings: [
          { ...config.durable_objects.bindings[0], script_name: "another-worker" },
          config.durable_objects.bindings[1],
        ],
      },
    },
  ]) {
    assert.throws(() => validateProductionConfig({ ...config, ...patch }, env, "1.2.3"));
  }
  assert.throws(() =>
    validateProductionConfig(
      {
        ...config,
        vars: { ...config.vars, OPENCONNECT_RELAY_ORIGIN: "https://relay.example.com" },
      },
      { ...env, OPENCONNECT_RELAY_ORIGIN: "https://relay.example.com" },
      "1.2.3",
    ),
  );
});

test("a production app release requires a configured relay serving the candidate version", () => {
  const release = readFileSync(join(__dirname, "../workflows/release.yml"), "utf8");
  const configJob = release.split("\n  relay_public_config:")[1].split("\n  build_bundle:")[0];
  assert.match(configJob, /Missing required production relay origin/);
  assert.match(configJob, /Production release requires a real relay origin/);
  assert.match(configJob, /curl .*"\$relay_url\/health"/);
  assert.match(configJob, /"openconnect-cf"/);
  assert.match(release, /needs: \[preflight, relay_public_config\]/);

  const command = /        run: \|\n((?:          .*\n|\n)+)/.exec(configJob)[1];
  const cwd = join(__dirname, "../..");
  const sourceVersion = require("../../apps/server/package.json").version;
  const run = (channel, candidate, liveVersion) =>
    spawnSync("bash", ["-c", 'curl() { printf "%s\\n" "$RELAY_HEALTH"; }\n' + command], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        RELEASE_CHANNEL: channel,
        RELEASE_VERSION: candidate,
        OPENCONNECT_RELAY_ORIGIN: env.OPENCONNECT_RELAY_ORIGIN,
        RELAY_HEALTH: JSON.stringify({ ok: true, engine: "openconnect-cf", version: liveVersion }),
        GITHUB_OUTPUT: "/dev/null",
      },
    });
  const candidate = "0.1.13-pr.16076.45";
  const oldRelay = run("stable", candidate, "0.1.13-pr.16076.44");
  assert.equal(oldRelay.status, 1);
  assert.match(oldRelay.stderr, /not serving the required release/);
  const sameRelay = run("stable", candidate, candidate);
  assert.equal(sameRelay.status, 0, sameRelay.stderr);
  const nightly = run("nightly", "0.1.13-nightly.20261202.1", sourceVersion);
  assert.equal(nightly.status, 0, nightly.stderr);
});

test("workflow verifies the target and recovery bookmark before migration and deploy", () => {
  const workflow = readFileSync(join(__dirname, "../workflows/deploy-relay.yml"), "utf8");
  const steps = [
    "Validate private production configuration",
    "d1 info INDEX_DB",
    "d1 time-travel info INDEX_DB",
    "d1 migrations apply INDEX_DB",
    "wrangler deploy\n",
    "Verify deployed relay",
    "Publish relay deploy commit status",
  ];
  let previous = -1;
  for (const step of steps) {
    const position = workflow.indexOf(step);
    assert.ok(position > previous, step);
    previous = position;
  }
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(workflow.match(/CLOUDFLARE_API_TOKEN:/g).length, 1);
});
