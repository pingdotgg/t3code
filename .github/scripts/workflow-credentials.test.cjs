const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { setMobileVersion } = require("./set-mobile-version.cjs");
const { RELEASE_PACKAGE_FILES, setReleaseVersion } = require("./set-release-version.cjs");

const read = (path) => readFileSync(join(__dirname, "..", path), "utf8");

function jobs(path) {
  const body = read(path).split(/^jobs:\n/m)[1];
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const steps = (block) => block.split(/^ {4,6}- /m).slice(1);
const runsProjectCode = (block) =>
  /setup-vp@|setup-ci-deps|eas-local-build|expo-github-action|\b(?:vp|pnpm|npm|npx|eas) /.test(
    block,
  );

test("npm publishing is bound to the environment that admits only main and v* tags", () => {
  const publish = jobs("workflows/release.yml").publish_cli;
  assert.match(publish, /^ {6}id-token: write$/m);
  assert.match(publish, /^ {4}environment: production$/m);
});

test("release attestation runs on GitHub-hosted production without project code, and release holds no signing credentials", () => {
  const { attest_release, release } = jobs("workflows/release.yml");
  assert.match(attest_release, /^ {4}runs-on: ubuntu-24\.04$/m);
  assert.match(attest_release, /^ {4}environment: production$/m);
  assert.match(attest_release, /^ {6}contents: read$/m);
  assert.match(attest_release, /^ {6}id-token: write$/m);
  assert.match(attest_release, /^ {6}attestations: write$/m);
  assert.doesNotMatch(attest_release, /actions\/checkout|secrets\.|merge-multiple: true/);
  assert.ok(!runsProjectCode(attest_release), "attest_release runs project code");
  assert.doesNotMatch(release, /id-token: write|attestations: write/);
});

test("release attestation enforces complete per-platform inventory and promoted-stable provenance", () => {
  const { attest_release } = jobs("workflows/release.yml");
  const runBlock = (id) =>
    steps(attest_release)
      .find((step) => step.startsWith(`id: ${id}\n`))
      .split(/^ {8}run: \|\n/m)[1]
      .replace(/^ {10}/gm, "");
  const idsScript = runBlock("artifact_ids");
  const inventoryScript = runBlock("inventory");
  const predicateScript = runBlock("provenance_predicate");

  const artifacts = {
    "desktop-mac-arm64": ["T3-Code-arm64.dmg", "T3-Code-arm64-mac.zip"],
    "desktop-mac-x64": ["T3-Code-x64.dmg", "T3-Code-x64-mac.zip"],
    "desktop-linux-x64": ["T3-Code-x86_64.AppImage", "T3-Code-amd64.deb"],
    "desktop-linux-arm64": ["T3-Code-arm64.AppImage", "T3-Code-arm64.deb"],
    "desktop-win-x64": ["T3-Code-x64-setup.exe"],
    "desktop-win-arm64": ["T3-Code-arm64-setup.exe"],
    "cli-mac-arm64": ["t3-1.0.0-darwin-arm64.tar.gz"],
    "cli-linux-x64": ["t3-1.0.0-linux-x64.tar.gz"],
    "cli-linux-arm64": ["t3-1.0.0-linux-arm64.tar.gz"],
    "cli-win-x64": ["t3-1.0.0-win-x64.zip"],
    "cli-win-arm64": ["t3-1.0.0-win-arm64.zip"],
  };

  function runInventory({ omitArtifact = null, omitFile = null, extraArtifactFile = null } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "t3-attest-inventory-"));
    try {
      const githubOutput = join(dir, "github-output");
      const runnerTemp = join(dir, "temp");
      mkdirSync(runnerTemp);
      writeFileSync(githubOutput, "");

      const idsResult = spawnSync("bash", ["-c", idsScript], {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: githubOutput,
          IDS: "101 102 103 104 105 106 201 202 203 204 205",
        },
      });
      assert.equal(idsResult.status, 0, idsResult.stderr);
      assert.equal(
        readFileSync(githubOutput, "utf8").trim(),
        "ids=101,102,103,104,105,106,201,202,203,204,205",
      );

      for (const [name, files] of Object.entries(artifacts)) {
        if (name === omitArtifact) continue;
        const artifactDir = join(dir, "release-artifacts", name);
        mkdirSync(artifactDir, { recursive: true });
        for (const file of files) {
          if (file === omitFile) continue;
          writeFileSync(join(artifactDir, file), `${name}:${file}\n`);
        }
        if (extraArtifactFile?.artifact === name) {
          writeFileSync(join(artifactDir, extraArtifactFile.file), "extra\n");
        }
      }

      const result = spawnSync("bash", ["-c", inventoryScript], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp },
      });
      const checksums =
        result.status === 0
          ? readFileSync(join(runnerTemp, "release-attestation", "checksums.txt"), "utf8")
              .trim()
              .split("\n")
          : [];
      return { status: result.status, stderr: result.stderr, checksums };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const complete = runInventory();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(complete.checksums.length, Object.values(artifacts).flat().length);

  const missingWinArmCli = runInventory({ omitArtifact: "cli-win-arm64" });
  assert.equal(missingWinArmCli.status, 1);
  assert.match(
    missingWinArmCli.stderr,
    /Expected 11 downloaded release artifact directories, found 10/,
  );

  const missingLinuxArmDeb = runInventory({ omitFile: "T3-Code-arm64.deb" });
  assert.equal(missingLinuxArmDeb.status, 1);
  assert.match(missingLinuxArmDeb.stderr, /Missing \*\.deb in artifact: desktop-linux-arm64/);

  const hiddenSignerBinary = runInventory({
    extraArtifactFile: { artifact: "desktop-win-x64", file: ".fixture.exe" },
  });
  assert.equal(hiddenSignerBinary.status, 1);
  assert.match(hiddenSignerBinary.stderr, /Unexpected hidden release asset: \.fixture\.exe/);

  const dir = mkdtempSync(join(tmpdir(), "t3-attest-predicate-"));
  try {
    const githubOutput = join(dir, "github-output");
    writeFileSync(githubOutput, "");
    const predResult = spawnSync("bash", ["-c", predicateScript], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: githubOutput,
        RUNNER_TEMP: dir,
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "pingdotgg/t3code",
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: "b".repeat(40),
        GITHUB_WORKFLOW_REF: "pingdotgg/t3code/.github/workflows/release.yml@refs/heads/main",
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_RUN_ID: "123",
        GITHUB_RUN_ATTEMPT: "1",
        REPOSITORY_ID: "1",
        REPOSITORY_OWNER_ID: "2",
        RUNNER_ENVIRONMENT: "github-hosted",
        RELEASE_REF: "a".repeat(40),
        NIGHTLY_TAG: "v0.1.0-nightly.20261129.1",
      },
    });
    assert.equal(predResult.status, 0, predResult.stderr);
    const predicate = JSON.parse(readFileSync(join(dir, "slsa-provenance.json"), "utf8"));
    assert.deepEqual(predicate.buildDefinition.resolvedDependencies, [
      {
        name: "source",
        uri: "git+https://github.com/pingdotgg/t3code@refs/tags/v0.1.0-nightly.20261129.1",
        digest: { gitCommit: "a".repeat(40) },
      },
      {
        name: "workflow",
        uri: "git+https://github.com/pingdotgg/t3code@refs/heads/main",
        digest: { gitCommit: "b".repeat(40) },
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the web preview gives the Vercel token to the deploy step only, after an install without lifecycle scripts", () => {
  const deploy = jobs("workflows/web-preview.yml").deploy;
  assert.doesNotMatch(deploy.split(/^ {4}steps:\n/m)[0], /secrets\./);
  const withSecrets = steps(deploy).filter((step) => step.includes("secrets."));
  assert.equal(withSecrets.length, 1);
  assert.match(withSecrets[0], /name: Deploy preview/);
  assert.match(deploy, /run-install: \|\n {12}args:\n {14}- --ignore-scripts\n/);
});

const mobileWorkflows = [
  "workflows/mobile-eas-preview.yml",
  "workflows/mobile-eas-preview-build.yml",
  "workflows/mobile-eas-production.yml",
  "workflows/mobile-eas-production-build.yml",
  "workflows/mobile-nitro-cd.yml",
];

for (const path of mobileWorkflows) {
  test(`${path}: no job that installs or builds can push to the repository`, () => {
    for (const [name, block] of Object.entries(jobs(path))) {
      if (/^ {4}uses: /m.test(block)) continue;
      const writes = /contents: write|write-all|record-build-tag|create-github-app-token/.test(
        block,
      );
      assert.match(block, /^ {4}permissions:\n/m, `${name} declares its permissions`);
      assert.ok(!(writes && runsProjectCode(block)), `${name} holds a write token and runs code`);
    }
  });
}

test("the build record is pushed by the record job of each build workflow", () => {
  for (const path of [
    "workflows/mobile-eas-preview-build.yml",
    "workflows/mobile-eas-production-build.yml",
  ]) {
    const { record, ...builds } = jobs(path);
    assert.match(record, /uses: \.\/\.github\/actions\/record-build-tag/);
    assert.match(record, /^ {6}contents: write/m);
    for (const block of Object.values(builds)) assert.match(block, /^ {6}contents: read$/m);
  }
});

test("jobs that push run this workflow's own actions", () => {
  for (const file of mobileWorkflows) {
    for (const [name, block] of Object.entries(jobs(file))) {
      if (!/contents: write|create-github-app-token/.test(block)) continue;
      const jobSteps = steps(block);
      const checkout = jobSteps.findIndex((step) => /^ +ref: .*\b(?:inputs|needs)\./m.test(step));
      if (checkout === -1) continue;
      const local = jobSteps.slice(checkout).filter((step) => /^ +uses: \.\//m.test(step));
      assert.equal(local.length, 0, `${file} ${name} runs a local action from another checkout`);
    }
  }
});

const recordScript = read("actions/record-build-tag/action.yml")
  .split(/^ {6}run: \|\n/m)[1]
  .replace(/^ {8}/gm, "")
  .replace(/^remote=.*$/m, 'remote="$TEST_REMOTE"');

function recordTag(commitOf, failedFetches = 0) {
  const directory = mkdtempSync(join(tmpdir(), "t3-record-tag-"));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    const remote = join(directory, "remote.git");
    const work = join(directory, "work");
    git(directory, "init", "--quiet", "--bare", remote);
    git(directory, "init", "--quiet", "--initial-branch=main", work);
    const commit = (message) => {
      git(
        work,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        message,
      );
      return git(work, "rev-parse", "HEAD");
    };
    const shas = { first: commit("first") };
    shas.head = commit("second");
    git(work, "push", "--quiet", remote, "main");
    git(work, "checkout", "--quiet", "--detach");
    shas.elsewhere = commit("not on main");
    git(work, "push", "--quiet", remote, "HEAD:refs/heads/other");
    git(work, "checkout", "--quiet", "main");
    // The first fetches fail, and the waits between attempts are skipped.
    const bin = join(directory, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/bash\nif [ "$1" = fetch ] && [ "$(wc -l < "$FETCHES")" -lt "$FAILED_FETCHES" ]; then echo x >> "$FETCHES"; exit 1; fi\nexec "$REAL_GIT" "$@"\n`,
    );
    writeFileSync(join(bin, "sleep"), "#!/bin/bash\n");
    chmodSync(join(bin, "git"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    writeFileSync(join(directory, "fetches"), "");
    const result = spawnSync("bash", ["-c", recordScript], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        REAL_GIT: execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
        FETCHES: join(directory, "fetches"),
        FAILED_FETCHES: String(failedFetches),
        HOME: directory,
        TEST_REMOTE: remote,
        GITHUB_REF: "refs/heads/main",
        TAG: "build/1",
        MESSAGE: "",
        REPLACE: "false",
        COMMIT: commitOf(shas),
      },
    });
    const tagged = git(directory, "ls-remote", remote, "refs/tags/build/1").split(/\s/)[0];
    return { status: result.status, tagged, shas };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the build record tags the named commit only when it is on the workflow's ref", () => {
  const onRef = recordTag((shas) => shas.first);
  assert.deepEqual([onRef.status, onRef.tagged], [0, onRef.shas.first]);
  const retried = recordTag((shas) => shas.first, 2);
  assert.deepEqual([retried.status, retried.tagged], [0, retried.shas.first]);
  assert.equal(recordTag((shas) => shas.first, 3).status, 1);
  const head = recordTag(() => "");
  assert.deepEqual([head.status, head.tagged], [0, head.shas.head]);
  for (const commitOf of [(shas) => shas.elsewhere, () => "main", () => "0".repeat(40)]) {
    const refused = recordTag(commitOf);
    assert.deepEqual([refused.status, refused.tagged], [1, ""]);
  }
});

test("the store build record job runs the workflow's own action and passes the built commit as data", () => {
  const { record } = jobs("workflows/mobile-eas-production-build.yml");
  assert.doesNotMatch(record, /^ +ref: /m);
  assert.match(record, /^ {10}commit: \$\{\{ inputs\.sha \}\}$/m);
});

test("release deploys give the Vercel token to the deploy step only", () => {
  const all = jobs("workflows/release.yml");
  for (const name of ["build_web", "build_marketing"]) {
    assert.doesNotMatch(all[name].split(/^ {4}steps:\n/m)[0], /secrets\.VERCEL/);
    const withToken = steps(all[name]).filter((step) => step.includes("secrets.VERCEL_TOKEN"));
    assert.equal(withToken.length, 1);
    assert.match(withToken[0], /name: Build staged deployment/);
  }
});

test("the version override token covers this repository only", () => {
  const { version, production } = jobs("workflows/mobile-eas-production.yml");
  const mint = steps(version).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.doesNotMatch(production, /RELEASE_APP|create-github-app-token/);
});

test("the release version bump is pushed by a job that installs nothing, with a token for this repository only", () => {
  const { finalize } = jobs("workflows/release.yml");
  const mint = steps(finalize).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.ok(!runsProjectCode(finalize), "finalize holds a write token and runs code");
  assert.match(finalize, /run: node \.github\/scripts\/set-release-version\.cjs /);
});

test("the Vite+ toolchain is cached before the job installs or runs project code", () => {
  const names = Array.from(
    read("actions/setup-ci-deps/action.yml").matchAll(
      /^ {4}- name: (.+)\n(?: {6}.*\n)*? {6}uses: (\S+)|^ {4}- name: (.+)$/gm,
    ),
    (match) => ({ name: match[1] ?? match[3], uses: match[2] ?? "" }),
  );
  const index = (name) => names.findIndex((step) => step.name === name);
  assert.match(names[index("Restore Vite+")].uses, /^actions\/cache\/restore@/);
  assert.match(names[index("Save Vite+")].uses, /^actions\/cache\/save@/);
  assert.ok(index("Save Vite+") < index("Resolve pnpm store"));
  assert.ok(index("Save Vite+") < index("Install dependencies"));
  // The combined action saves at the end of the job, after everything ran.
  assert.ok(names.every((step) => !step.uses.startsWith("actions/cache@")));
});

const forkPreview = jobs("workflows/mobile-eas-preview-fork.yml");
const forkPreviewScript = (id) =>
  new (Object.getPrototypeOf(async () => {}).constructor)(
    "github",
    "context",
    "core",
    steps(forkPreview.request)
      .find((step) => step.startsWith(`id: ${id}\n`))
      .split(/^ {10}script: \|\n/m)[1]
      .split(/^ {0,11}\S/m)[0]
      .replace(/^ {12}/gm, ""),
  );
const consume = forkPreviewScript("consume");
const pin = forkPreviewScript("pin");
const forkPreviewEnvironment = /^ {10}ENVIRONMENT: (\S+)$/m.exec(forkPreview.request)[1];

test("a fork preview is requested by a job that reads no secrets and checks out nothing", () => {
  const { request } = forkPreview;
  assert.doesNotMatch(request, /secrets\.|actions\/checkout|^ {4}environment:/m);
  assert.ok(!runsProjectCode(request), "request runs project code");
  assert.match(request, /^ {6}sha: \$\{\{ steps\.pin\.outputs\.sha \}\}$/m);
  const pinStep = steps(request).find((step) => step.startsWith("id: pin\n"));
  assert.match(pinStep, /^ {8}if: steps\.consume\.outputs\.consumed == 'true'$/m);
});

test("every fork preview job that reads a secret or runs the PR's code waits in the environment and builds the requested commit", () => {
  const { request: _request, comment, ...gated } = forkPreview;
  assert.deepEqual(Object.keys(gated), ["preview", "android-build", "ios-build"]);
  for (const [name, block] of Object.entries(gated)) {
    assert.match(block, /^ {4}needs: (?:request|\[request, preview\])$/m, name);
    assert.ok(
      block.includes(`\n    environment:\n      name: ${forkPreviewEnvironment}\n`),
      `${name} waits in ${forkPreviewEnvironment}`,
    );
    assert.doesNotMatch(block, /github\.event\.pull_request\.head/, name);
    const refs = Array.from(block.matchAll(/^ {10}ref: (.+)$/gm), (match) => match[1]);
    assert.deepEqual(refs, ["${{ needs.request.outputs.sha }}"], name);
    const jobSteps = steps(block);
    assert.match(jobSteps[0], /^name: Confirm the PR is still open\n/, name);
    assert.ok(jobSteps.findIndex((step) => /secrets\.|actions\/checkout/.test(step)) > 0, name);
  }
  assert.match(gated.preview, /^ {4}if: needs\.request\.outputs\.sha != ''$/m);
  assert.doesNotMatch(comment, /secrets\.|^ +ref: |github\.event\.pull_request\.head/m);
});

async function runPin(environment, sha = "a".repeat(40)) {
  const outputs = {};
  const written = { comments: [], summary: "", failed: "" };
  await pin(
    {
      async request(route, params) {
        assert.equal(route, "GET /repos/{owner}/{repo}/environments/{environment_name}");
        assert.equal(params.environment_name, forkPreviewEnvironment);
        if (!environment) throw Object.assign(new Error("missing"), { status: 404 });
        return { data: environment };
      },
      rest: { issues: { createComment: async ({ body }) => written.comments.push(body) } },
    },
    {
      repo: { owner: "example", repo: "app" },
      serverUrl: "https://github.example",
      runId: 99,
      payload: { sender: { login: "labeler" }, pull_request: { number: 7, head: { sha } } },
    },
    {
      setFailed: (message) => (written.failed = message),
      setOutput: (name, value) => (outputs[name] = value),
      summary: {
        addRaw(text) {
          written.summary += text;
          return this;
        },
        async write() {},
      },
    },
  );
  return { outputs, ...written };
}

test("a fork preview request names the commit where the reviewer reads it", async () => {
  process.env.ENVIRONMENT = forkPreviewEnvironment;
  const sha = "a".repeat(40);
  const reviewers = { type: "required_reviewers", reviewers: [{ type: "Team" }] };
  const named = await runPin({ protection_rules: [{ type: "branch_policy" }, reviewers] });
  assert.deepEqual(named.outputs, { sha });
  assert.equal(named.failed, "");
  assert.deepEqual(named.comments, [named.summary]);
  assert.ok(named.summary.includes(`https://github.example/example/app/pull/7/commits/${sha}`));
  assert.ok(named.summary.includes("https://github.example/example/app/actions/runs/99"));
  // Quoted, or YAML would end the title at the " #".
  assert.match(
    read("workflows/mobile-eas-preview-fork.yml"),
    /^run-name: "\$\{\{ .*format\('Mobile preview of #\{0\} at \{1\}', github\.event\.pull_request\.number, github\.event\.pull_request\.head\.sha\) \|\| '' \}\}"$/m,
  );
});

test("a fork preview request builds nothing unless the environment has required reviewers", async () => {
  process.env.ENVIRONMENT = forkPreviewEnvironment;
  for (const environment of [
    undefined,
    {},
    { protection_rules: [] },
    { protection_rules: [{ type: "branch_policy" }, { type: "wait_timer", wait_timer: 5 }] },
    { protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
  ]) {
    const refused = await runPin(environment);
    assert.deepEqual([refused.outputs, refused.comments, refused.summary], [{}, [], ""]);
    assert.match(refused.failed, /no required reviewers/);
  }
  const noCommit = await runPin(
    { protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }] },
    "main",
  );
  assert.deepEqual([noCommit.outputs, noCommit.comments], [{}, []]);
  assert.match(noCommit.failed, /no head commit/);
});

async function runConsume(permission, removeStatus, removed = []) {
  const outputs = {};
  await consume(
    {
      rest: {
        repos: {
          async getCollaboratorPermissionLevel({ username }) {
            assert.equal(username, "labeler");
            if (permission === undefined) throw Object.assign(new Error("denied"), { status: 403 });
            return { data: { permission } };
          },
        },
        issues: {
          async removeLabel(params) {
            if (removeStatus) throw Object.assign(new Error("gone"), { status: removeStatus });
            removed.push(params.name);
          },
        },
      },
    },
    {
      repo: { owner: "example", repo: "app" },
      payload: {
        sender: { login: "labeler" },
        label: { name: "deploy" },
        pull_request: { number: 7 },
      },
    },
    { info() {}, warning() {}, setOutput: (name, value) => (outputs[name] = value) },
  );
  return { outputs, removed };
}

for (const [permission, consumed] of [
  ["admin", "true"],
  ["maintain", "true"],
  ["write", "true"],
  ["triage", "false"],
  ["read", "false"],
  ["none", "false"],
]) {
  test(`a fork preview label from ${permission} access is removed and ${consumed === "true" ? "builds" : "builds nothing"}`, async () => {
    assert.deepEqual(await runConsume(permission), {
      outputs: { consumed },
      removed: ["deploy"],
    });
  });
}

test("a fork preview label is removed even when the access lookup fails", async () => {
  const removed = [];
  await assert.rejects(runConsume(undefined, undefined, removed), { status: 403 });
  assert.deepEqual(removed, ["deploy"]);
});

test("a fork preview label removed before the run builds nothing", async () => {
  assert.deepEqual(await runConsume("admin", 404), { outputs: { consumed: "false" }, removed: [] });
});

test("a version override rewrites only the app version", () => {
  const config = read("../apps/mobile/app.config.ts");
  const next = setMobileVersion(config, "9.8.7");
  assert.match(next, /^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "9\.8\.7",$/m);
  assert.equal(setMobileVersion(next, "9.8.7"), next);
  assert.deepEqual(
    next.split("\n").filter((line, index) => line !== config.split("\n")[index]).length,
    1,
  );
  for (const version of ["", "1", "1.2.3.4", "1.2-beta", '1.2", extra: "x']) {
    assert.throws(() => setMobileVersion(config, version), /two or three dot-separated integers/);
  }
  assert.throws(() => setMobileVersion("export default {};", "1.2.3"), /Could not update/);
});

test("a release version bump rewrites only the version of each release manifest", () => {
  const listed = /releasePackageFiles = \[\n([^\]]+)\]/.exec(
    read("../scripts/lib/tagged-source-version.ts"),
  )[1];
  assert.deepEqual(
    RELEASE_PACKAGE_FILES,
    Array.from(listed.matchAll(/"([^"]+)"/g), (m) => m[1]),
  );
  for (const file of RELEASE_PACKAGE_FILES) {
    const manifest = read(`../${file}`);
    const next = setReleaseVersion(manifest, "98.7.6");
    assert.equal(JSON.parse(next).version, "98.7.6");
    assert.deepEqual(
      { ...JSON.parse(next), version: "" },
      { ...JSON.parse(manifest), version: "" },
    );
    assert.equal(setReleaseVersion(next, "98.7.6"), next);
    assert.deepEqual(
      next.split("\n").filter((line, index) => line !== manifest.split("\n")[index]).length,
      1,
    );
  }
  for (const version of ["", "1", "1.2", "v1.2.3", '1.2.3", "x": "y']) {
    assert.throws(() => setReleaseVersion('{\n  "version": "1.0.0"\n}\n', version), /Invalid/);
  }
  assert.equal(
    setReleaseVersion('{\n  "version": "1.0.0"\n}\n', "1.2.3-rc.1"),
    '{\n  "version": "1.2.3-rc.1"\n}\n',
  );
  assert.throws(() => setReleaseVersion('{\n  "name": "x"\n}\n', "1.2.3"), /exactly one/);
});
