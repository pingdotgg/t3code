const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const {
  REMOTE_DIR_ENV,
  REMOTE_HOST_ENV,
  STAGING_REF_PREFIX,
  landRemote,
  main,
  testing: {
    RemoteConfigError,
    buildRemoteLandCommand,
    buildRemoteProbeCommand,
    buildSshArgs,
    normalizeOriginUrl,
    parseLandArgs,
    parseLandingResultLine,
    parseRemoteHosts,
    probeRemoteHost,
    shellQuote,
    validateRemoteDir,
    validateRemoteHost,
  },
} = require("./landing-turn.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");
const { runShell } = require("./landing-turn.signals.testkit.cjs");
const { POSIX_ONLY } = require("./landing-turn.env.testkit.cjs");
const { recordsOf } = require("./landing-turn.records.testkit.cjs");

test("AB#7668: CLI flag parsing, input validation, SSH option safety, and quoting", async (t) => {
  assert.deepEqual(parseLandArgs("land", []), {
    rebased: undefined,
    finalizeCommand: undefined,
    remoteSpec: undefined,
    remoteDir: undefined,
    local: false,
  });
  assert.deepEqual(
    parseLandArgs("land", [
      "--finalize",
      "echo ok",
      "--remote",
      "box-a,box-b",
      "--remote-dir",
      "/srv/CodeShip",
    ]),
    {
      rebased: undefined,
      finalizeCommand: "echo ok",
      remoteSpec: "box-a,box-b",
      remoteDir: "/srv/CodeShip",
      local: false,
    },
  );
  assert.deepEqual(parseLandArgs("land", ["--local", "--finalize", "echo ok"]), {
    rebased: undefined,
    finalizeCommand: "echo ok",
    remoteSpec: undefined,
    remoteDir: undefined,
    local: true,
  });

  // Reject conflicting, duplicate, missing, blank, or unknown flags.
  for (const bad of [
    ["--local", "--remote", "linux-box"],
    ["--remote", "linux-box", "--local"],
    ["--remote"],
    ["--remote", "   "],
    ["--remote", "a", "--remote", "b"],
    ["--remote-dir"],
    ["--remote-dir", ""],
    ["--remote-dir", "/a", "--remote-dir", "/b"],
    ["--local", "--local"],
    ["--finalize", "a", "--finalize", "b"],
    ["--unknown"],
    ["--remote", "box", "extra"],
  ]) {
    assert.equal(parseLandArgs("land", bad), null, JSON.stringify(bad));
  }

  // Valid SSH host tokens and deduplication preserving order.
  assert.deepEqual(parseRemoteHosts("linux-box, zoro@100.64.0.1, [::1], fe80::1%eth0, linux-box"), [
    "linux-box",
    "zoro@100.64.0.1",
    "[::1]",
    "fe80::1%eth0",
  ]);
  assert.equal(validateRemoteHost("my_host+1.example.com"), "my_host+1.example.com");
  assert.equal(validateRemoteDir("/srv/CodeShip"), "/srv/CodeShip");

  // Reject SSH option injection, shell metacharacters, empty list segments, and control characters.
  for (const badHost of [
    "",
    "   ",
    "-oProxyCommand=evil",
    "-v",
    "host;rm -rf /",
    "host$(id)",
    "host`id`",
    "host name",
    "host'quote",
    'host"quote',
    "host\nline",
    "host\0nul",
  ]) {
    assert.throws(() => validateRemoteHost(badHost), RemoteConfigError, JSON.stringify(badHost));
  }
  for (const badList of ["", "host1,", ",host1", "host1,,host2", "ok,-oProxyCommand=evil"]) {
    assert.throws(() => parseRemoteHosts(badList), RemoteConfigError, JSON.stringify(badList));
  }
  for (const badDir of ["", "   ", "/tmp/a\0b", "/tmp/a\nb", "/tmp/a\x1fb"]) {
    assert.throws(() => validateRemoteDir(badDir), RemoteConfigError, JSON.stringify(badDir));
  }

  // Strict single-quoting and `--` separator before host in ssh argv.
  assert.equal(shellQuote("it's $HOME; rm -rf /"), "'it'\\''s $HOME; rm -rf /'");
  assert.throws(() => shellQuote("bad\0arg"), RemoteConfigError);
  const sshArgs = buildSshArgs("zoro@linux-box", "echo hi");
  const separatorIndex = sshArgs.indexOf("--");
  assert.ok(separatorIndex > 0);
  assert.equal(sshArgs[separatorIndex + 1], "zoro@linux-box");
  assert.equal(sshArgs[separatorIndex + 2], "echo hi");
  assert.ok(sshArgs.includes("BatchMode=yes"));

  // Origin URL normalization treats HTTPS and SSH URLs for the same repo as equal.
  assert.equal(
    normalizeOriginUrl("https://github.com/GigaZoro/CodeShip.git"),
    normalizeOriginUrl("git@github.com:GigaZoro/CodeShip"),
  );
  assert.equal(
    normalizeOriginUrl("ssh://git@github.com/GigaZoro/CodeShip.git/"),
    normalizeOriginUrl("https://github.com/gigazoro/codeship"),
  );

  // CLI rejects unsafe hosts and conflicting flags with exit 2 and zero SSH calls or local fallback.
  const { root, clone, commit } = setup();
  try {
    const dir = clone("invalid-cli");
    commit(dir, "a.txt");
    const errors = [];
    t.mock.method(console, "error", (line) => errors.push(String(line)));
    let sshCalls = 0;
    let localChecks = 0;
    const opts = {
      cwd: dir,
      check: () => ((localChecks += 1), true),
      probeHost: async () => ((sshCalls += 1), { host: "x", ok: false, reason: "should not run" }),
    };

    assert.equal(await main(["land", "--remote", "-oProxyCommand=evil"], opts), 2);
    assert.equal(await main(["land", "--remote", "host;rm -rf /"], opts), 2);
    assert.equal(await main(["land", "--local", "--remote", "linux-box"], opts), 2);
    assert.equal(
      await main(["land"], { ...opts, env: { [REMOTE_HOST_ENV]: "-oProxyCommand=evil" } }),
      2,
    );
    assert.equal(
      await main(["land", "--remote", "linux-box", "--remote-dir", "/tmp/bad\ndir"], opts),
      2,
    );
    assert.equal(sshCalls, 0);
    assert.equal(localChecks, 0);
    assert.ok(errors.some((line) => line.includes("invalid remote host")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7668: T3_LANDING_REMOTE_HOST/DIR env defaults, --local override, and infinite-recursion guard", async (t) => {
  const { root, origin, git, clone, commit } = setup();
  try {
    const local = clone("env-defaults");
    commit(local, "env.txt");
    const tip = git(local, "rev-parse", "HEAD");
    const logs = [];
    t.mock.method(console, "log", (line) => logs.push(String(line)));

    // Env defaults route land to remote host + dir.
    let probedHost = null;
    let probedDir = null;
    const envCode = await main(["land"], {
      cwd: local,
      env: { [REMOTE_HOST_ENV]: "vps-box", [REMOTE_DIR_ENV]: "/opt/CodeShip" },
      probeHost: async ({ host, remoteDir }) => {
        probedHost = host;
        probedDir = remoteDir;
        return { host, ok: true, dir: remoteDir, load1: 0.1, cpus: 4 };
      },
      runRemote: async () => ({ code: 1, result: { status: "check-failed" } }),
    });
    assert.equal(envCode, 1);
    assert.equal(probedHost, "vps-box");
    assert.equal(probedDir, "/opt/CodeShip");

    // --local overrides T3_LANDING_REMOTE_HOST (even an invalid one) and runs locally.
    let sshCalled = false;
    const localCode = await main(["land", "--local"], {
      cwd: local,
      env: { [REMOTE_HOST_ENV]: "-oProxyCommand=ignored-when-local" },
      probeHost: async () => ((sshCalled = true), { host: "x", ok: false }),
      check: () => true,
    });
    assert.equal(localCode, 0);
    assert.equal(sshCalled, false);
    assert.equal(git(origin, "rev-parse", "main"), tip);

    // Remote command is single-line `sh -c`, clears remote env vars, and safely passes finalizeCommand.
    const cmd = buildRemoteLandCommand({
      remoteDir: "/opt/CodeShip",
      stagingRef: `${STAGING_REF_PREFIX}1234`,
      tip,
      runId: "1234",
      finalizeCommand: "echo 'safe $VAR'",
    });
    assert.ok(cmd.startsWith("exec sh -c "));
    assert.equal(cmd.includes("\n"), false);
    assert.ok(cmd.includes("unset T3_LANDING_REMOTE_HOST T3_LANDING_REMOTE_DIR"));
    assert.ok(cmd.includes("exec node .github/scripts/landing-turn.cjs"));
    assert.ok(cmd.includes("CHILD_PID=$!"));
    assert.ok(cmd.includes(shellQuote("echo 'safe $VAR'")));
    // AB#11766: its cleanup waits out another worktree's packed-refs lock before it gives up a temporary ref.
    assert.match(cmd, /-c core\.packedRefsTimeout=[1-9]\d* branch -D /);
    assert.match(cmd, /-c core\.packedRefsTimeout=[1-9]\d* update-ref -d /);

    // buildRemoteLandCommand rejects missing/empty remoteDir and malformed stagingRef values.
    for (const badDir of [undefined, null, "", "   "]) {
      assert.throws(
        () =>
          buildRemoteLandCommand({
            remoteDir: badDir,
            stagingRef: `${STAGING_REF_PREFIX}1234`,
            tip,
            runId: "1234",
          }),
        RemoteConfigError,
        JSON.stringify(badDir),
      );
    }
    for (const badRef of [
      "refs/heads/main",
      STAGING_REF_PREFIX,
      `${STAGING_REF_PREFIX}has space`,
      `${STAGING_REF_PREFIX}has\nnewline`,
      `${STAGING_REF_PREFIX}has\0nul`,
    ]) {
      assert.throws(
        () =>
          buildRemoteLandCommand({
            remoteDir: "/opt/CodeShip",
            stagingRef: badRef,
            tip,
            runId: "1234",
          }),
        /invalid staging ref/,
        JSON.stringify(badRef),
      );
    }

    // parseLandingResultLine enforces the exact terminal status allowlist, boolean releaseConfirmed, and SHA validation for landed.
    assert.equal(
      parseLandingResultLine(JSON.stringify({ status: "landed", commit: tip }))?.status,
      "landed",
    );
    assert.equal(
      parseLandingResultLine(
        JSON.stringify({ status: "landed", commit: tip, releaseConfirmed: true }),
      )?.releaseConfirmed,
      true,
    );
    assert.equal(
      parseLandingResultLine(
        JSON.stringify({ status: "landed", commit: tip, releaseConfirmed: false }),
      )?.releaseConfirmed,
      false,
    );
    assert.equal(
      parseLandingResultLine(
        JSON.stringify({ status: "landed", commit: tip, releaseConfirmed: "yes" }),
      ),
      null,
    );
    assert.equal(
      parseLandingResultLine(
        JSON.stringify({ status: "landed", commit: tip, releaseConfirmed: 1 }),
      ),
      null,
    );
    assert.equal(
      parseLandingResultLine(
        JSON.stringify({ status: "landed", commit: tip, releaseConfirmed: null }),
      ),
      null,
    );
    assert.equal(parseLandingResultLine('{"status":"landed","commit":"abc"}'), null);
    assert.equal(parseLandingResultLine('{"status":"landed"}'), null);
    // A remote host that backs off a twice-failed commit ends the landing: checking locally would be the third run.
    assert.equal(parseLandingResultLine('{"status":"check-backoff"}')?.status, "check-backoff");
    assert.equal(parseLandingResultLine('{"status":"remote-unavailable"}'), null);
    assert.equal(parseLandingResultLine('{"status":"bogus-status"}'), null);
    assert.equal(parseLandingResultLine("not json"), null);

    // Probe helper handles banner output, invalid dir, timeout, and spawn error cleanly.
    const bannerProbe = await probeRemoteHost({
      host: "box",
      execSsh: async () => ({
        code: 0,
        stopped: false,
        stdout: 'Welcome to Ubuntu\n{"ok":true,"dir":"/srv/CodeShip","load1":0.5,"cpus":4}\n',
        stderr: "",
      }),
    });
    assert.deepEqual(bannerProbe, {
      host: "box",
      ok: true,
      dir: "/srv/CodeShip",
      load1: 0.5,
      cpus: 4,
    });
    const badDirProbe = await probeRemoteHost({
      host: "box",
      execSsh: async () => ({
        code: 0,
        stopped: false,
        stdout: `${JSON.stringify({ ok: true, dir: "/srv/bad\ndir", load1: 0.1, cpus: 4 })}\n`,
        stderr: "",
      }),
    });
    assert.equal(badDirProbe.ok, false);
    assert.ok(badDirProbe.reason.includes("control characters"));
    const timedOutProbe = await probeRemoteHost({
      host: "box",
      execSsh: async () => ({ code: null, stopped: true, stdout: "", stderr: "" }),
    });
    assert.deepEqual(timedOutProbe, {
      host: "box",
      ok: false,
      reason: "probe timed out",
      fallback: "timeout",
    });
    const spawnErrProbe = await probeRemoteHost({
      host: "box",
      execSsh: async () => {
        throw Object.assign(new Error("spawn ssh ENOENT"), { code: "ENOENT" });
      },
    });
    assert.deepEqual(spawnErrProbe, {
      host: "box",
      ok: false,
      reason: "spawn ssh ENOENT",
      fallback: "ssh-missing",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AB#7668: probe command strips embedded Git credentials and matches SSH remote origin", async (t) => {
  const secretUrl = "https://user:ghp_secret123@github.com/org/repo.git";
  const normalized = normalizeOriginUrl(secretUrl);
  assert.equal(normalized, "github.com/org/repo");
  // Idempotent on already-normalized remote origin strings.
  assert.equal(normalizeOriginUrl(normalized), "github.com/org/repo");

  // RFC 3986 schemes: git+https/git+ssh strip credentials; unsupported/malformed schemes fail closed without leaking secrets.
  assert.equal(
    normalizeOriginUrl("git+https://user:ghp_secret@github.com/org/repo.git"),
    "github.com/org/repo",
  );
  assert.equal(normalizeOriginUrl("git+ssh://git@github.com/org/repo.git/"), "github.com/org/repo");
  assert.equal(normalizeOriginUrl("ftp://user:ghp_secret@example.com/repo.git"), "");
  assert.equal(normalizeOriginUrl("ftps://user:ghp_secret@example.com/repo.git"), "");
  assert.equal(normalizeOriginUrl("custom+scheme://user:ghp_secret@example.com/repo.git"), "");
  assert.equal(normalizeOriginUrl("https://user:ghp_secret@bad host/org/repo.git"), "");

  // buildRemoteProbeCommand fails closed on malformed or unsupported expectedOriginUrl without leaking secrets.
  for (const badOrigin of [
    "https://user:ghp_secret@bad host/org/repo.git",
    "ftp://user:ghp_secret@example.com/repo.git",
  ]) {
    assert.throws(
      () => buildRemoteProbeCommand("/srv/CodeShip", badOrigin),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /invalid expected origin URL/i);
        assert.equal(error.message.includes("ghp_secret"), false);
        assert.equal(error.message.includes("user:"), false);
        return true;
      },
      badOrigin,
    );
  }

  const probeCmd = buildRemoteProbeCommand("/srv/CodeShip", secretUrl);
  assert.ok(probeCmd.startsWith("exec sh -c "));
  assert.equal(probeCmd.includes("\n"), false);
  assert.equal(probeCmd.includes("ghp_secret123"), false);
  assert.equal(probeCmd.includes("user:"), false);
  assert.ok(probeCmd.includes("'github.com/org/repo'"));

  // landRemote normalizes origin URL locally before passing it to probeHost and fails closed on malformed/missing origin.
  const { root, git, clone, commit } = setup();
  try {
    const local = clone("cred-local");
    commit(local, "a.txt");
    git(local, "remote", "set-url", "origin", secretUrl);
    let seenExpectedOrigin = null;
    const res = await landRemote({
      cwd: local,
      remote: "origin",
      hosts: "linux-box",
      probeHost: async ({ host, expectedOriginUrl }) => {
        seenExpectedOrigin = expectedOriginUrl;
        return { host, ok: false, reason: "probe-only", fallback: "ssh-auth" };
      },
    });
    assert.equal(res.status, "remote-refused");
    assert.equal(seenExpectedOrigin, "github.com/org/repo");

    // Malformed credentialed local origin must fail closed before probing any remote host and never leak the secret.
    const stderrLines = [];
    t.mock.method(process.stderr, "write", (chunk) => stderrLines.push(String(chunk)) > 0);
    git(local, "remote", "set-url", "origin", "https://user:ghp_secret@bad host/org/repo.git");
    let probes = 0;
    let remoteRuns = 0;
    const badOriginRes = await landRemote({
      cwd: local,
      remote: "origin",
      hosts: "linux-box",
      probeHost: async ({ host }) => ((probes += 1), { host, ok: true, dir: "/srv/mismatched" }),
      runRemote: async () => ((remoteRuns += 1), { code: 0, result: { status: "landed" } }),
    });
    assert.deepEqual(badOriginRes, { status: "remote-refused", remoteFallback: "origin-mismatch" });
    assert.equal(probes, 0);
    assert.equal(remoteRuns, 0);
    assert.equal(stderrLines.join("").includes("ghp_secret"), false);
    assert.equal(JSON.stringify(recordsOf(local)).includes("ghp_secret"), false);

    // Missing local origin remote also fails closed before probing any remote host.
    git(local, "remote", "remove", "origin");
    const missingOriginRes = await landRemote({
      cwd: local,
      remote: "origin",
      hosts: "linux-box",
      probeHost: async ({ host }) => ((probes += 1), { host, ok: true, dir: "/srv/mismatched" }),
      runRemote: async () => ((remoteRuns += 1), { code: 0, result: { status: "landed" } }),
    });
    assert.deepEqual(missingOriginRes, {
      status: "remote-refused",
      remoteFallback: "origin-mismatch",
    });
    assert.equal(probes, 0);
    assert.equal(remoteRuns, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "AB#7668: POSIX probe command built from credentialed HTTPS URL matches remote git@github.com origin",
  POSIX_ONLY,
  async () => {
    const { root, git, clone } = setup();
    try {
      const remoteCheckout = clone("remote-ssh-origin");
      const scriptsDir = path.join(remoteCheckout, ".github", "scripts");
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.writeFileSync(path.join(scriptsDir, "landing-turn.cjs"), "// stub\n");
      git(remoteCheckout, "remote", "set-url", "origin", "git@github.com:org/repo.git");

      const probeCmd = buildRemoteProbeCommand(
        remoteCheckout,
        "https://user:ghp_secret123@github.com/org/repo.git",
      );
      assert.equal(probeCmd.includes("ghp_secret123"), false);

      const probeEnv = {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      };
      const probe = await runShell(probeCmd, probeEnv);
      assert.equal(probe.code, 0, probe.stderr);
      const parsed = JSON.parse(probe.stdout.trim());
      assert.equal(parsed.ok, true);
      assert.equal(fs.realpathSync(parsed.dir), fs.realpathSync(remoteCheckout));

      const mismatch = await runShell(
        buildRemoteProbeCommand(
          remoteCheckout,
          "https://user:ghp_secret123@github.com/other/repo.git",
        ),
        probeEnv,
      );
      assert.equal(mismatch.code, 0, mismatch.stderr);
      const mismatchParsed = JSON.parse(mismatch.stdout.trim());
      assert.equal(mismatchParsed.ok, false);
      assert.equal(mismatchParsed.reason, "origin remote mismatch");

      // Remote checkout with git+https credentialed origin matches normalized https origin.
      git(
        remoteCheckout,
        "remote",
        "set-url",
        "origin",
        "git+https://user:ghp_secret@github.com/org/repo.git",
      );
      const gitPlusProbe = await runShell(
        buildRemoteProbeCommand(remoteCheckout, "https://github.com/org/repo.git"),
        probeEnv,
      );
      assert.equal(gitPlusProbe.code, 0, gitPlusProbe.stderr);
      assert.equal(JSON.parse(gitPlusProbe.stdout.trim()).ok, true);

      // Remote checkout with unsupported ftp:// scheme fails closed as origin remote mismatch.
      git(
        remoteCheckout,
        "remote",
        "set-url",
        "origin",
        "ftp://user:ghp_secret@example.com/repo.git",
      );
      const ftpProbe = await runShell(
        buildRemoteProbeCommand(remoteCheckout, "https://github.com/org/repo.git"),
        probeEnv,
      );
      assert.equal(ftpProbe.code, 0, ftpProbe.stderr);
      const ftpParsed = JSON.parse(ftpProbe.stdout.trim());
      assert.equal(ftpParsed.ok, false);
      assert.equal(ftpParsed.reason, "origin remote mismatch");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
