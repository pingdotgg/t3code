// Run: node --test fork/mobile/release.test.ts
// The phone apps' release (fork/mobile/release.sh, fork/mobile/mini-build.sh): what is checked before an upload, and what is
// refused before anything is sent to the Mac mini. The mini is stood in for by a fake `ssh` that logs and refuses all.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTest from "node:test";

import { compare, missingExtensions, required } from "./entitlements.mjs";

const HERE = import.meta.dirname;
const temp = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv2-phone-"));

// As an archive of the app is signed (Apple Development), and as the App Store's export signs it.
const ARCHIVED = {
  "application-identifier": "TEAMID1234.sh.invincible.bot",
  "aps-environment": "development",
  "com.apple.developer.team-identifier": "TEAMID1234",
  "com.apple.security.application-groups": ["group.sh.invincible.bot"],
  "get-task-allow": true,
  "keychain-access-groups": ["TEAMID1234.sh.invincible.bot"],
};
const EXPORTED = {
  ...ARCHIVED,
  "aps-environment": "production",
  "beta-reports-active": true,
  "get-task-allow": false,
};

NodeTest.test("an export with what the archive asks for, for the App Store, passes", () => {
  NodeAssert.deepEqual(compare(ARCHIVED, EXPORTED), []);
  const extension = { ...ARCHIVED, "aps-environment": undefined };
  delete extension["aps-environment"];
  delete extension["keychain-access-groups"];
  const exported = { ...extension, "beta-reports-active": true, "get-task-allow": false };
  NodeAssert.deepEqual(compare(extension, exported), []);
});

for (const [why, exported] of [
  // What an archive built unsigned exports as: it uploads, and the app loses its group, its keychain and push.
  [
    "an export of an unsigned archive",
    {
      "application-identifier": "TEAMID1234.sh.invincible.bot",
      "beta-reports-active": true,
      "com.apple.developer.team-identifier": "TEAMID1234",
      "get-task-allow": false,
    },
  ],
  ["push still for development", { ...EXPORTED, "aps-environment": "development" }],
  ["a debugger allowed", { ...EXPORTED, "get-task-allow": true }],
  ["another app group", { ...EXPORTED, "com.apple.security.application-groups": ["group.other"] }],
  [
    "an entitlement the archive hasn't",
    { ...EXPORTED, "com.apple.developer.icloud-services": ["CloudKit"] },
  ],
] as const)
  NodeTest.test(`an export with ${why} is refused, naming entitlements, never their values`, () => {
    const problems = compare(ARCHIVED, exported);
    NodeAssert.ok(problems.length > 0);
    for (const problem of problems) NodeAssert.doesNotMatch(problem, /TEAMID1234|group\.|CloudKit/);
  });

NodeTest.test(
  "the production app must carry its group, keychain and push, whatever the archive had",
  () => {
    NodeAssert.deepEqual(required(EXPORTED, { app: true }), []);
    const extension = {
      "com.apple.security.application-groups": ["group.sh.invincible.bot"],
      "get-task-allow": false,
    };
    NodeAssert.deepEqual(required(extension, { app: false }), []);
    // Missing from both the archive and the export: compare() can't see it, required() does.
    const withoutPush = { ...EXPORTED } as Record<string, unknown>;
    delete withoutPush["aps-environment"];
    const archivedWithoutPush = { ...ARCHIVED } as Record<string, unknown>;
    delete archivedWithoutPush["aps-environment"];
    NodeAssert.deepEqual(compare(archivedWithoutPush, withoutPush), []);
    NodeAssert.deepEqual(required(withoutPush, { app: true }), ["push isn't production"]);
    NodeAssert.deepEqual(required({ "get-task-allow": false }, { app: false }), [
      "the app group is missing",
    ]);
    const withoutKeychain = { ...EXPORTED } as Record<string, unknown>;
    delete withoutKeychain["keychain-access-groups"];
    NodeAssert.deepEqual(required(withoutKeychain, { app: true }), [
      "the keychain group is missing",
    ]);
  },
);

NodeTest.test("both of the app's extensions must be there, whatever the archive had", () => {
  NodeAssert.deepEqual(
    missingExtensions(["sh.invincible.bot.sharing", "sh.invincible.bot.widgets"]),
    [],
  );
  // Missing from both archive and export: comparing them can't see it.
  NodeAssert.deepEqual(missingExtensions(["sh.invincible.bot.sharing"]), [
    "the extension sh.invincible.bot.widgets is missing",
  ]);
});

const MINUTE = "202612041200";

/** release.sh in a repository of its own, with `ssh` and `git ls-remote`'s main stood in for. */
function release(
  args: ReadonlyArray<string>,
  {
    dirty = false,
    behind = false,
    mini = "galahad@mini.invalid",
    builds = false,
    tagged = false,
  } = {},
) {
  const repo = temp();
  const git = (...more: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...more], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    }).trim();
  for (const file of [
    "release.sh",
    "mini-build.sh",
    "mini-tidy.sh",
    "apk-certs.sh",
    "entitlements.mjs",
  ]) {
    NodeFS.mkdirSync(NodePath.join(repo, "fork", "mobile"), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(HERE, file), NodePath.join(repo, "fork", "mobile", file));
  }
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "x");
  // main on "GitHub": this commit, or one past it.
  const remote = temp();
  git("clone", "-q", "--bare", repo, remote);
  // A tag of this run's release name there already: the run's minute is MINUTE (its `date` is stood in for).
  if (tagged) git("push", "-q", remote, `HEAD:refs/tags/android-${MINUTE}`);
  if (behind) {
    NodeFS.writeFileSync(NodePath.join(repo, "later"), "x");
    git("add", ".");
    git("commit", "-q", "-m", "later");
    git("push", "-q", remote, "HEAD:main");
    git("reset", "-q", "--hard", "HEAD~1");
  }
  if (dirty) NodeFS.writeFileSync(NodePath.join(repo, "stray"), "a file not committed\n");
  const bin = temp();
  // The run's minute, fixed: its `date +%Y%m%d%H%M` says MINUTE, anything else is the real date's.
  NodeFS.writeFileSync(
    NodePath.join(bin, "date"),
    `#!/usr/bin/env bash\n[ "$*" = "-u +%Y%m%d%H%M" ] && { echo ${MINUTE}; exit; }\nexec /bin/date "$@"\n`,
    { mode: 0o755 },
  );
  const log = NodePath.join(bin, "ssh.log");
  NodeFS.writeFileSync(
    NodePath.join(bin, "ssh"),
    // `builds`: the mini takes the copy (mkdir, tar) and its build fails; otherwise it refuses everything.
    builds
      ? `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\ncat > /dev/null\ncase "$*" in *mini-build.sh*) exit 1 ;; esac\nexit 0\n`
      : `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nexit 97\n`,
    { mode: 0o755 },
  );
  const run = NodeChildProcess.spawnSync(
    "bash",
    [NodePath.join(repo, "fork/mobile/release.sh"), ...args],
    {
      encoding: "utf8",
      input: "",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: temp(),
        INVAPP_MINI: mini,
        INVAPP_MAIN_REMOTE: remote,
        INVAPP_PHONE_OUT: temp(),
      },
    },
  );
  const calls = NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [];
  return { run, calls };
}

for (const [why, args, options, said] of [
  ["no platform is named", [], {}, /usage/],
  ["the platform isn't one", ["windows"], {}, /usage/],
  ["no mini is named", ["android"], { mini: "" }, /the Mac mini/],
  ["the tree isn't clean", ["android"], { dirty: true }, /isn't clean/],
  ["the commit isn't main's head", ["ios"], { behind: true }, /main's head/],
  [
    "the release's tag is there already",
    ["android"],
    { tagged: true },
    /android-[0-9]{12} is there already/,
  ],
] as const)
  NodeTest.test(`nothing is sent to the mini where ${why}`, () => {
    const { run, calls } = release(args, options);
    NodeAssert.notEqual(run.status, 0);
    NodeAssert.match(run.stderr, said);
    NodeAssert.deepEqual(calls, []);
  });

NodeTest.test("main's head, from a clean tree, goes to the mini", () => {
  const { run, calls } = release(["android"]);
  // The stand-in refuses the copy, so the run stops there.
  NodeAssert.notEqual(run.status, 0);
  NodeAssert.equal(calls.length, 1, calls.join("\n"));
  NodeAssert.match(calls[0]!, /mkdir work\/invapp-desk\.noindex\/phone-[0-9a-f]{12}-[0-9]{12}$/);
});

/** mini-build.sh as the mini runs it, in a home of its own. */
async function miniBuild(
  args: ReadonlyArray<string>,
  {
    checkout = false,
    stdin = "",
    keychain = false,
    before = async (_lock: string): Promise<void> => {},
  } = {},
) {
  const home = temp();
  const work = NodePath.join(home, "work", "invapp-desk.noindex");
  NodeFS.mkdirSync(NodePath.join(work, "phone-0123456789ab-202612041200"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(work, "tmp"));
  if (checkout) NodeFS.mkdirSync(NodePath.join(work, "phone-0123456789ab-202612041200", ".git"));
  if (keychain) {
    NodeFS.mkdirSync(NodePath.join(home, "Library", "Keychains"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, "Library", "Keychains", "invincible-ios.keychain-db"),
      "",
    );
    NodeFS.mkdirSync(NodePath.join(home, ".invincible-ios"));
    NodeFS.writeFileSync(NodePath.join(home, ".invincible-ios", "keychain-pass"), "not-a-password");
  }
  const lock = NodePath.join(work, "tmp", "ios-signing.lock");
  await before(lock);
  const run = NodeChildProcess.spawnSync("bash", [NodePath.join(HERE, "mini-build.sh"), ...args], {
    encoding: "utf8",
    input: stdin,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home },
  });
  return Object.assign(run, { lock, tmp: NodePath.join(work, "tmp") });
}

const COPY = "phone-0123456789ab-202612041200";
for (const [why, args, options, said] of [
  ["the copy's name isn't one", ["../elsewhere", "202612041200", "ios"], {}, /not a copy's name/],
  ["the build isn't a minute", [COPY, "2026", "android"], {}, /yyyymmddHHMM/],
  ["the platform isn't one", [COPY, "202612041200", "web"], {}, /ios-prepare, ios or android/],
  ["there's no iOS keychain", [COPY, "202612041200", "ios"], {}, /no iOS keychain/],
  [
    "it is a git checkout",
    [COPY, "202612041200", "android"],
    { checkout: true },
    /not a git checkout/,
  ],
] as const)
  NodeTest.test(`the mini builds nothing where ${why}`, async () => {
    const run = await miniBuild(args, options);
    NodeAssert.notEqual(run.status, 0);
    NodeAssert.match(run.stderr, said);
  });

// What the signing step is sent: the ids, then a key (made up here).
const SIGNING_INPUT =
  "ASC_KEY_ID=ABCDE12345\nASC_ISSUER_ID=01234567-89ab-cdef-0123-456789abcdef\n" +
  "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n";
const LOCK = NodePath.join(HERE, "signing-lock.pl");
/** Whether the signing lock is held, asked as a signing step asks it. */
const held = (lock: string) =>
  NodeChildProcess.spawnSync("perl", [LOCK, lock, "true"]).status === 75;
/**
 * Another signing step: a shell holding the lock, and a child of it (its signing) that the lock goes to as well. The shell
 * prints the child's pid only once it holds the lock (signing-lock.pl takes it before running the shell), and ends when
 * the child does (`wait`): `exited` is the step gone whole. The child runs until it is killed, however long a test takes.
 */
const holder = async (lock: string) => {
  const shell = NodeChildProcess.spawn(
    "perl",
    [LOCK, lock, "bash", "-c", "tail -f /dev/null & echo $!; wait"],
    {
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const exited = NodeEvents.once(shell, "exit");
  const lines = NodeReadline.createInterface({ input: shell.stdout });
  const [line] = await Promise.race([
    NodeEvents.once(lines, "line"),
    NodeEvents.once(lines, "close").then(() => [undefined]),
  ]);
  lines.close();
  const child = Number(line);
  NodeAssert.ok(Number.isInteger(child) && child > 1, `no child pid from the holder: ${line}`);
  return { shell, child, exited };
};

NodeTest.test("a second signing step is refused while one holds the keychain", async () => {
  let other: Awaited<ReturnType<typeof holder>> | undefined;
  try {
    const run = await miniBuild([COPY, "202612041200", "ios"], {
      keychain: true,
      stdin: SIGNING_INPUT,
      before: async (lock) => {
        other = await holder(lock);
      },
    });
    NodeAssert.equal(run.status, 75);
    NodeAssert.match(run.stderr, /another iPhone build is signing/);
  } finally {
    if (other) {
      process.kill(other.child, "SIGKILL");
      other.shell.kill("SIGKILL");
    }
  }
});

NodeTest.test("the lock stays while any part of a step runs, its shell killed or not", async () => {
  let other: Awaited<ReturnType<typeof holder>> | undefined;
  try {
    const run = await miniBuild([COPY, "202612041200", "ios"], {
      keychain: true,
      stdin: SIGNING_INPUT,
      before: async (lock) => {
        other = await holder(lock);
        other.shell.kill("SIGKILL");
        // The shell has exited (SIGKILL); its signing child still holds the lock.
        await other.exited;
        NodeAssert.ok(held(lock));
      },
    });
    NodeAssert.equal(run.status, 75);
  } finally {
    if (other) process.kill(other.child, "SIGKILL");
  }
});

NodeTest.test(
  "the signing step needs the project made first, and frees the lock however it ends",
  async () => {
    const run = await miniBuild([COPY, "202612041200", "ios"], {
      keychain: true,
      stdin: SIGNING_INPUT,
    });
    NodeAssert.notEqual(run.status, 0);
    NodeAssert.match(run.stderr, /run ios-prepare first/);
    NodeAssert.ok(!held(run.lock));
  },
);

NodeTest.test(
  "a step that was killed outright leaves no lock, and its key folders go",
  async () => {
    const run = await miniBuild([COPY, "202612041200", "ios"], {
      keychain: true,
      stdin: SIGNING_INPUT,
      before: async (lock) => {
        const killed = await holder(lock);
        NodeFS.mkdirSync(NodePath.join(NodePath.dirname(lock), "asc.left"));
        // Its signing killed outright: the shell's `wait` ends with it, and the shell after. Both gone, the lock is free.
        process.kill(killed.child, "SIGKILL");
        await killed.exited;
        NodeAssert.ok(!held(lock));
      },
    });
    NodeAssert.match(run.stderr, /run ios-prepare first/);
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(run.tmp, "asc.left")));
  },
);

NodeTest.test("a release whose build fails removes the copy it made on the mini", () => {
  const { run, calls } = release(["android"], { builds: true });
  NodeAssert.notEqual(run.status, 0);
  NodeAssert.match(calls.at(-2)!, /mini-build\.sh phone-[0-9a-f]{12}-[0-9]{12} [0-9]{12} android$/);
  // mini-tidy.sh, sent on stdin: it removes the copy unless a build of it still runs there.
  NodeAssert.match(calls.at(-1)!, / bash -s -- phone-[0-9a-f]{12}-[0-9]{12}$/);
});

/** fork/mobile/mini-tidy.sh as the mini runs it, in a home of its own. */
const miniTidy = (home: string, copy: string, bin?: string) =>
  NodeChildProcess.spawnSync("bash", [NodePath.join(HERE, "mini-tidy.sh"), copy], {
    encoding: "utf8",
    env: { PATH: `${bin ? `${bin}:` : ""}/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home },
  });
/** A copy on a mini of its own (a home by its real path, as lsof names folders), with an APK built from it. */
const miniCopy = () => {
  const home = NodeFS.realpathSync(temp());
  const work = NodePath.join(home, "work", "invapp-desk.noindex");
  const inside = NodePath.join(work, COPY, "apps", "mobile");
  NodeFS.mkdirSync(inside, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(work, "out"));
  NodeFS.writeFileSync(NodePath.join(work, "out", `${COPY}-arm64-unsigned.apk`), "");
  NodeFS.writeFileSync(NodePath.join(inside, "build.log"), "");
  return { home, work, inside };
};
/** The copy stays while `child` runs, and goes, with its APK, once it has exited. */
async function keptWhile(
  child: NodeChildProcess.ChildProcess,
  { home, work, inside }: ReturnType<typeof miniCopy>,
) {
  const exited = NodeEvents.once(child, "exit");
  try {
    await NodeEvents.once(child, "spawn");
    const kept = miniTidy(home, COPY);
    NodeAssert.equal(kept.status, 1);
    NodeAssert.match(kept.stderr, /still runs on the mini/);
    NodeAssert.ok(NodeFS.existsSync(inside));
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  const gone = miniTidy(home, COPY);
  NodeAssert.equal(gone.status, 0, gone.stderr);
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(work, COPY)));
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(work, "out", `${COPY}-arm64-unsigned.apk`)));
}

NodeTest.test(
  "the mini's copy stays while anything still works in it, and goes once nothing does",
  async () => {
    const mini = miniCopy();
    NodeAssert.equal(miniTidy(mini.home, "../elsewhere").status, 1);
    // A build's child still working in the copy, its mini-build.sh gone.
    await keptWhile(
      NodeChildProcess.spawn("tail", ["-f", "/dev/null"], { cwd: mini.inside, stdio: "ignore" }),
      mini,
    );
  },
);

NodeTest.test(
  "the mini's copy stays while a process working elsewhere still names a path in it",
  async () => {
    const mini = miniCopy();
    const log = NodePath.join(mini.inside, "build.log");
    await keptWhile(
      NodeChildProcess.spawn("tail", ["-f", log], { cwd: mini.home, stdio: "ignore" }),
      mini,
    );
  },
);

NodeTest.test("the mini's copy stays when its processes can't be searched", () => {
  const mini = miniCopy();
  const bin = temp();
  // pgrep's 1 is "none"; 2 and 3 are its own failures, which say nothing of what runs.
  NodeFS.writeFileSync(NodePath.join(bin, "pgrep"), "#!/usr/bin/env bash\nexit 2\n", {
    mode: 0o755,
  });
  const kept = miniTidy(mini.home, COPY, bin);
  NodeAssert.equal(kept.status, 1);
  NodeAssert.match(kept.stderr, /couldn't search the processes/);
  NodeAssert.ok(NodeFS.existsSync(mini.inside));
});

NodeTest.test("the mini's copy stays when what works in it can't be listed", () => {
  const mini = miniCopy();
  const bin = temp();
  NodeFS.writeFileSync(NodePath.join(bin, "lsof"), "#!/usr/bin/env bash\nexit 1\n", {
    mode: 0o755,
  });
  const kept = miniTidy(mini.home, COPY, bin);
  NodeAssert.equal(kept.status, 1);
  NodeAssert.match(kept.stderr, /couldn't list what works in/);
  NodeAssert.ok(NodeFS.existsSync(mini.inside));
});
