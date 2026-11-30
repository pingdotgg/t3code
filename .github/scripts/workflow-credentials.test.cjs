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
const stepScript = (block, name) =>
  steps(block)
    .find((step) => step.startsWith(`name: ${name}\n`))
    .split(/^        run: \|\n/m)[1]
    .replace(/^ {10}/gm, "");
const runsProjectCode = (block) =>
  /setup-vp@|setup-ci-deps|eas-local-build|expo-github-action|\b(?:vp|pnpm|npm|npx|eas) /.test(
    block,
  );

test("npm publishing uses provenance without checking out project code", () => {
  const publish = jobs("workflows/release.yml").publish_npm;
  assert.match(publish, /^ {6}id-token: write$/m);
  assert.match(publish, /actions\/setup-node@/);
  assert.match(publish, /node-version: "24"/);
  assert.match(publish, /package-manager-cache: false/);
  assert.doesNotMatch(publish, /NPM_TOKEN|secrets\./);
  assert.doesNotMatch(publish, /actions\/checkout/);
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

test("the fork release does not deploy hosted web surfaces", () => {
  const all = jobs("workflows/release.yml");
  assert.equal(all.build_web, undefined);
  assert.equal(all.build_marketing, undefined);
  assert.doesNotMatch(read("workflows/release.yml"), /VERCEL_TOKEN/);
});

test("the release refuses a version tag that points at another commit", () => {
  const prepare = jobs("workflows/release.yml").prepare;
  assert.ok(prepare.includes('gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag"'));
  assert.ok(prepare.includes('if [[ "$tag_commit" != "$ref" ]]; then'));
  assert.ok(prepare.includes("Refusing to release $tag"));
  assert.ok(prepare.includes("Could not verify whether $tag already exists"));
});

test("npm-only builds use the tag commit of a release with CLI assets", () => {
  const prepare = jobs("workflows/release.yml").prepare;
  const cwd = mkdtempSync(join(tmpdir(), "simplycode-npm-only-"));
  const output = join(cwd, "output");
  try {
    const run = ({ tagExists = true, missingAsset = "" } = {}) => {
      const script = `gh() {
        if [[ "$1" == release ]]; then
          for asset in SHA256SUMS t3-0.1.12-linux-x64.tar.gz t3-0.1.12-win32-x64.zip; do
            if [[ "$asset" != "$MISSING_ASSET" ]]; then echo "$asset"; fi
          done
          return
        fi
        if [[ "$TAG_EXISTS" == false ]]; then
          echo 'gh: Not Found (HTTP 404)' >&2
          return 1
        fi
        echo '{"object":{"sha":"tagged-commit","type":"commit"}}'
      }
      jq() {
        case "$2" in
          .object.sha) echo tagged-commit ;;
          .object.type) echo commit ;;
          *) return 1 ;;
        esac
      }
      ${stepScript(prepare, "Resolve version")}`;
      const result = spawnSync("bash", ["-c", script], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "test/repo",
          GITHUB_SHA: "dispatch-commit",
          GITHUB_OUTPUT: output,
          RAW_VERSION: "0.1.12",
          NPM_ONLY: "true",
          TAG_EXISTS: String(tagExists),
          MISSING_ASSET: missingAsset,
        },
      });
      assert.ifError(result.error);
      return result;
    };

    const missing = run({ tagExists: false });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /tag v0\.1\.12 does not exist/);
    const incomplete = run({ missingAsset: "t3-0.1.12-linux-x64.tar.gz" });
    assert.equal(incomplete.status, 1);
    assert.match(
      incomplete.stderr,
      /published release v0\.1\.12 is missing t3-0\.1\.12-linux-x64\.tar\.gz/,
    );
    const existing = run();
    assert.equal(existing.status, 0, existing.stderr);
    assert.equal(readFileSync(output, "utf8"), "version=0.1.12\ntag=v0.1.12\nref=tagged-commit\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("npm-only publication does not need platform builds or GitHub Release writes", () => {
  const all = jobs("workflows/release.yml");
  for (const job of ["cli_linux_x64", "desktop_mac", "release"]) {
    assert.match(all[job], /^    if: \$\{\{ !inputs\.npm_only \}\}$/m);
  }
  assert.match(all.desktop_win_x64, /needs: \[prepare, build_bundle, cli_linux_x64\]/);
  assert.match(all.update_readme_checksums, /needs: \[prepare, release\]/);
  const build = steps(all.build_bundle).find((step) =>
    step.startsWith("name: Build server, web, and desktop bundles\n"),
  );
  assert.match(build, /if: \$\{\{ !inputs\.npm_only \}\}/);
  assert.match(all.publish_npm, /!cancelled\(\) && !inputs\.dry_run/);
  assert.match(all.publish_npm, /needs\.build_bundle\.result == 'success'/);
  assert.match(all.publish_npm, /inputs\.npm_only \|\| needs\.release\.result == 'success'/);
});

test("macOS release builds use standard runners without signing secrets", () => {
  const mac = jobs("workflows/release.yml").desktop_mac;
  assert.match(mac, /runner: macos-26/);
  assert.match(mac, /target: dmg/);
  assert.match(mac, /arch: \$\{\{ matrix\.arch \}\}/);
  assert.match(mac, /cli_archive: false/);
  assert.match(mac, /launch_check: \$\{\{ matrix\.arch == 'arm64' \}\}/);
  assert.doesNotMatch(mac, /^ {4}secrets:/m);
  assert.doesNotMatch(mac, /CSC_LINK|APPLE_API|MACOS_PROVISIONING_PROFILE/);
});

test("omitting Apple Silicon is an explicit manual release option", () => {
  const workflow = read("workflows/release.yml");
  assert.match(
    workflow,
    /^      skip_mac_arm64:\n        description: [^\n]+\n        required: false\n        default: false\n        type: boolean$/m,
  );
  const { desktop_mac: mac, release } = jobs("workflows/release.yml");
  assert.ok(mac.includes(`fromJSON(inputs.skip_mac_arm64 && '["x64"]' || '["arm64","x64"]')`));
  assert.match(release, /SKIP_MAC_ARM64: \$\{\{ inputs\.skip_mac_arm64 == true \}\}/);
  assert.match(
    release,
    /needs: \[prepare, build_bundle, cli_linux_x64, desktop_mac, desktop_win_x64\]/,
  );
});

test("release asset checks and notes match the selected macOS architectures", () => {
  const release = jobs("workflows/release.yml").release;
  const prepare = stepScript(release, "Prepare release assets");
  const notes = stepScript(release, "Write release notes");
  const intel = "SimplyCode-9.0.0-x64.dmg";
  const arm = "SimplyCode-9.0.0-arm64.dmg";

  const run = ({ skipArm, dmgs, missing }) => {
    const cwd = mkdtempSync(join(tmpdir(), "simplycode-release-assets-"));
    try {
      const assets = join(cwd, "release-assets");
      mkdirSync(assets);
      for (const name of [
        "SimplyCode-9.0.0-x64.exe",
        "t3-9.0.0-linux-x64.tar.gz",
        "t3-9.0.0-win32-x64.zip",
        "latest-win-x64.yml",
        "latest-mac.yml",
        ...dmgs,
      ]) {
        if (name !== missing) writeFileSync(join(assets, name), name);
      }
      const env = { ...process.env, VERSION: "9.0.0", SKIP_MAC_ARM64: String(skipArm) };
      const execute = (script) => {
        writeFileSync(join(cwd, "step.sh"), script);
        return spawnSync("bash", ["step.sh"], { cwd, env, encoding: "utf8" });
      };
      const result = execute(prepare);
      assert.ifError(result.error);
      if (missing) {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Missing expected macOS DMG:/);
        assert.ok(result.stderr.includes(missing));
        return;
      }
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const sums = readFileSync(join(assets, "SHA256SUMS"), "utf8");
      assert.ok(sums.includes(intel));
      assert.equal(sums.includes(arm), !skipArm);
      assert.ok(!sums.includes("latest-mac.yml"));
      const write = execute(notes);
      assert.ifError(write.error);
      assert.equal(write.status, 0, write.stdout + write.stderr);
      const markdown = readFileSync(join(cwd, "release-notes.md"), "utf8");
      assert.ok(markdown.includes(intel));
      assert.equal(markdown.includes(arm), !skipArm);
      assert.equal(markdown.includes("does not include an Apple Silicon DMG"), skipArm);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  run({ skipArm: false, dmgs: [intel, arm] });
  run({ skipArm: true, dmgs: [intel] });
  run({ skipArm: false, dmgs: [intel, arm], missing: arm });
  run({ skipArm: true, dmgs: [intel], missing: intel });
});

test("Intel-only publication refuses to change a release that already has an Apple Silicon DMG", () => {
  const cwd = mkdtempSync(join(tmpdir(), "simplycode-republish-"));
  try {
    const assets = join(cwd, "release-assets");
    mkdirSync(assets);
    writeFileSync(join(assets, "SimplyCode-9.0.0-x64.dmg"), "Intel fixture");
    const release = jobs("workflows/release.yml").release;
    writeFileSync(
      join(cwd, "step.sh"),
      `gh() {
        case "$2" in
          view) printf '%s\\n' "$PUBLISHED_ASSET" ;;
          *) printf 'write:%s\\n' "$2" ;;
        esac
      }
      ${stepScript(release, "Publish GitHub release")}`,
    );
    const publish = (asset) => {
      const result = spawnSync("bash", ["step.sh"], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "test/repo",
          TAG: "v9.0.0",
          TITLE: "fixture",
          SKIP_MAC_ARM64: "true",
          PUBLISHED_ASSET: asset,
        },
      });
      assert.ifError(result.error);
      return result;
    };
    const refused = publish("SimplyCode-9.0.0-arm64.dmg");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /already includes an Apple Silicon DMG/);
    assert.equal(refused.stdout, "");
    const allowed = publish("SimplyCode-9.0.0-x64.dmg");
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.deepEqual(allowed.stdout.trim().split(/\r?\n/), ["write:upload", "write:edit"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("the version override token covers this repository only", () => {
  const { version, production } = jobs("workflows/mobile-eas-production.yml");
  const mint = steps(version).find((step) => step.includes("create-github-app-token"));
  assert.doesNotMatch(mint, /^\s+(?:owner|repositories):/m);
  assert.match(mint, /^\s+permission-contents: write$/m);
  assert.doesNotMatch(production, /RELEASE_APP|create-github-app-token/);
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

const consumeScript = steps(jobs("workflows/mobile-eas-preview-fork.yml").preview)
  .find((step) => step.startsWith("id: consume\n"))
  .split(/^ {10}script: \|\n/m)[1]
  .replace(/^ {12}/gm, "");
const consume = new (Object.getPrototypeOf(async () => {}).constructor)(
  "github",
  "context",
  "core",
  consumeScript,
);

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
