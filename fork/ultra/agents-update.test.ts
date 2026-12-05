// Run: node --test fork/ultra/agents-update.test.ts
// A zone's agents follow their newest builds the server can drive (fork/ultra/agents-update.mjs), from a unit and timer
// of the zone's that zone setup installs.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  AGENT_BUDGET_MS,
  AGENTS,
  ciJobRunning,
  drivable,
  newer,
  pick,
  reported,
  restoreLinks,
  switchLinks,
  BY_ITS_UNIT,
  PAUSED,
  update,
} from "./agents-update.mjs";

const claude = AGENTS.find((agent) => agent.command === "claude")!;
const opencode = AGENTS.find((agent) => agent.command === "opencode")!;
const read = (file: string) =>
  NodeFS.readFileSync(NodePath.join(import.meta.dirname, file), "utf8");

NodeTest.test(
  "Claude Code follows npm's newest of next and latest, not the trailing stable",
  () => {
    // npm's tags on 5 Dec 2026.
    NodeAssert.equal(
      pick(claude, { stable: "2.1.332", latest: "2.1.337", next: "2.1.337" }),
      "2.1.337",
    );
    NodeAssert.equal(
      pick(claude, { stable: "2.1.400", latest: "2.1.337", next: "2.1.338" }),
      "2.1.338",
    );
    NodeAssert.equal(pick(claude, { latest: "2.1.340", next: "2.1.337" }), "2.1.340");
  },
);

NodeTest.test(
  "OpenCode follows 2.x releases; its 0.0.0 builds are read as OpenCode 1, so they don't count",
  () => {
    // @opencode/cli's tags on 5 Dec 2026.
    const tags = {
      latest: "2.4.5",
      next: "0.0.0-next-202606270058",
      beta: "0.0.0-beta-19507",
      dev: "0.0.0-dev-1404",
    };
    NodeAssert.equal(pick(opencode, tags), "2.4.5");
    NodeAssert.equal(pick(opencode, { ...tags, dev: "2.5.0" }), "2.5.0");
    NodeAssert.equal(pick(opencode, { ...tags, beta: "2.5.0-beta.1" }), "2.4.5");
    NodeAssert.equal(drivable(opencode, "1.19.6"), false);
    // The server speaks OpenCode 2's protocol: a 3.x is no update until it is known to drive one.
    NodeAssert.equal(drivable(opencode, "3.0.0"), false);
    NodeAssert.equal(pick(opencode, { ...tags, dev: "3.0.0" }), "2.4.5");
    NodeAssert.equal(pick(opencode, { latest: "1.19.6", dev: "0.0.0-dev-1" }), null);
    NodeAssert.equal(pick(opencode, {}), null);
  },
);

NodeTest.test(
  "OpenCode's lowest major is the one upstream's version probe calls OpenCode 2",
  () => {
    const probe = NodeFS.readFileSync(
      NodePath.join(
        import.meta.dirname,
        "../../packages/provider-opencode/src/server/versionProbe.ts",
      ),
      "utf8",
    );
    NodeAssert.match(probe, new RegExp(`major >= ${opencode.minMajor} \\? "v2" : "v1"`));
  },
);

NodeTest.test("Claude Code has no major the server stops at", () => {
  NodeAssert.equal(drivable(claude, "3.0.0"), true);
  NodeAssert.equal(drivable(claude, "1.0.0"), false);
});

NodeTest.test(
  "a command's version is read as the server's probe reads it, and compared whole",
  () => {
    NodeAssert.equal(reported("2.1.337 (Claude Code)\n"), "2.1.337");
    NodeAssert.equal(reported("opencode v2.4.5\n"), "2.4.5");
    NodeAssert.notEqual(reported("opencode v2.4.50\n"), "2.4.5");
    NodeAssert.equal(reported("command not found"), null);
  },
);

NodeTest.test("versions compare by number, part by part", () => {
  NodeAssert.equal(newer("2.1.337", "2.1.332"), true);
  NodeAssert.equal(newer("2.10.0", "2.9.9"), true);
  NodeAssert.equal(newer("2.1.332", "2.1.337"), false);
  NodeAssert.equal(newer("2.4.5", "2.4.5"), false);
});

NodeTest.test(
  "a job on one of the machine's CI runners is a Runner.Worker process, found by its name alone",
  () => {
    const proc = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "proc-"));
    try {
      const add = (pid: string, comm: string) => {
        NodeFS.mkdirSync(NodePath.join(proc, pid));
        NodeFS.writeFileSync(NodePath.join(proc, pid, "comm"), `${comm}\n`);
      };
      add("1", "systemd");
      add("42", "Runner.Listener");
      NodeFS.mkdirSync(NodePath.join(proc, "self"));
      NodeAssert.equal(ciJobRunning(proc), false);
      add("4242", "Runner.Worker");
      NodeAssert.equal(ciJobRunning(proc), true);
    } finally {
      NodeFS.rmSync(proc, { recursive: true, force: true });
    }
  },
);

NodeTest.test("a new version's links switch together, and back as they were", () => {
  const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bin-"));
  try {
    NodeFS.symlinkSync(
      "../lib/node_modules/@opencode/cli/bin/opencode.exe",
      NodePath.join(bin, "opencode"),
    );
    const before = switchLinks(bin, {
      opencode: "../lib/agents/opencode-2.4.6/node_modules/@opencode/cli/bin/opencode.exe",
      opencode2: "../lib/agents/opencode-2.4.6/node_modules/@opencode/cli/bin/opencode.exe",
    });
    NodeAssert.deepEqual(before, {
      opencode: "../lib/node_modules/@opencode/cli/bin/opencode.exe",
      opencode2: null,
    });
    NodeAssert.match(NodeFS.readlinkSync(NodePath.join(bin, "opencode2")), /opencode-2\.4\.6/);
    restoreLinks(bin, before);
    NodeAssert.equal(
      NodeFS.readlinkSync(NodePath.join(bin, "opencode")),
      "../lib/node_modules/@opencode/cli/bin/opencode.exe",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(bin, "opencode2")), false);
    NodeAssert.deepEqual(NodeFS.readdirSync(bin), ["opencode"]);
    // A command that is a file, not a link, is someone else's: nothing switches, not even the links before it.
    NodeFS.writeFileSync(NodePath.join(bin, "claude"), "");
    NodeAssert.throws(() => switchLinks(bin, { opencode: "x", claude: "y" }), /not a link/);
    NodeAssert.equal(
      NodeFS.readlinkSync(NodePath.join(bin, "opencode")),
      "../lib/node_modules/@opencode/cli/bin/opencode.exe",
    );
  } finally {
    NodeFS.rmSync(bin, { recursive: true, force: true });
  }
});

NodeTest.test(
  "a link that fails to switch puts back the ones before it; another program's link stops all",
  () => {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bin-"));
    try {
      const old = "../lib/node_modules/@opencode/cli/bin/opencode.exe";
      const fresh = "../lib/agents/opencode-2.4.6-x/node_modules/@opencode/cli/bin/opencode.exe";
      NodeFS.symlinkSync(old, NodePath.join(bin, "opencode"));
      // opencode2's new link can't be made (a folder sits where it goes) after opencode's has switched.
      NodeFS.mkdirSync(NodePath.join(bin, ".opencode2.new"));
      NodeFS.writeFileSync(NodePath.join(bin, ".opencode2.new", "x"), "");
      NodeAssert.throws(() => switchLinks(bin, { opencode: fresh, opencode2: fresh }));
      NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(bin, "opencode")), old);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(bin, "opencode2")), false);
      NodeFS.rmSync(NodePath.join(bin, ".opencode2.new"), { recursive: true });
      // A name the release declares but another program's link holds: nothing switches.
      NodeFS.symlinkSync("/usr/bin/true", NodePath.join(bin, "opencode2"));
      const owns = (link: string) => link.includes("/node_modules/@opencode/cli/");
      NodeAssert.throws(
        () => switchLinks(bin, { opencode: fresh, opencode2: fresh }, owns),
        /another program's/,
      );
      NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(bin, "opencode")), old);
      NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(bin, "opencode2")), "/usr/bin/true");
    } finally {
      NodeFS.rmSync(bin, { recursive: true, force: true });
    }
  },
);

/**
 * A home with OpenCode 2.4.5 installed the old, global way, and an npm that names 2.4.6 and installs a stand-in of it
 * (a script that answers "opencode v2.4.6") with no network. Returns what an update needs.
 */
function homeWithOpenCode({
  declares = ["opencode", "opencode2"],
  standIn = '#!/bin/sh\necho "opencode v2.4.6"\n',
}: { declares?: string[]; standIn?: string } = {}) {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "home-"));
  const oldBin = NodePath.join(home, ".local/lib/node_modules/@opencode/cli/bin");
  NodeFS.mkdirSync(oldBin, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(oldBin, "opencode.exe"),
    '#!/bin/sh\necho "opencode v2.4.5"\n',
    {
      mode: 0o755,
    },
  );
  const binDir = NodePath.join(home, ".local/bin");
  NodeFS.mkdirSync(binDir);
  const oldLink = "../lib/node_modules/@opencode/cli/bin/opencode.exe";
  for (const name of ["opencode", "opencode2"])
    NodeFS.symlinkSync(oldLink, NodePath.join(binDir, name));
  const manifest = JSON.stringify({
    name: "@opencode/cli",
    version: "2.4.6",
    bin: Object.fromEntries(declares.map((name) => [name, "bin/opencode.exe"])),
  });
  const standInFile = NodePath.join(home, "stand-in");
  NodeFS.writeFileSync(standInFile, standIn, { mode: 0o755 });
  const npm = NodePath.join(home, "npm");
  NodeFS.writeFileSync(
    npm,
    [
      "#!/bin/sh",
      "P=node_modules/@opencode/cli",
      'case "$1" in',
      `  view) echo '{"latest":"2.4.6"}' ;;`,
      `  install) mkdir -p $P/bin && printf '%s' '${manifest}' > $P/package.json &&` +
        ` cp '${standInFile}' $P/bin/opencode.exe ;;`,
      "  audit|rebuild) ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const proc = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "proc-"));
  const done = () => {
    NodeFS.rmSync(home, { recursive: true, force: true });
    NodeFS.rmSync(proc, { recursive: true, force: true });
  };
  return { home, binDir, oldLink, npm, proc, done };
}

const answer = (command: string) =>
  NodeChildProcess.execFileSync(command, ["--version"], { encoding: "utf8" }).trim();

NodeTest.test(
  "an update takes the new version into its own folder and switches both commands to it",
  () => {
    const { home, binDir, oldLink, npm, proc, done } = homeWithOpenCode();
    try {
      NodeAssert.equal(update(opencode, { home, npm, proc }), true);
      for (const name of ["opencode", "opencode2"]) {
        NodeAssert.match(
          NodeFS.readlinkSync(NodePath.join(binDir, name)),
          /^\.\.\/lib\/agents\/opencode-2\.4\.6-/,
        );
        NodeAssert.equal(answer(NodePath.join(binDir, name)), "opencode v2.4.6");
      }
      // The folder the old link pointed into stays, for a switch back by hand.
      NodeAssert.ok(NodeFS.existsSync(NodePath.resolve(binDir, oldLink)));
      NodeAssert.equal(update(opencode, { home, npm, proc }), true);
      NodeAssert.equal(NodeFS.readdirSync(NodePath.join(home, ".local/lib/agents")).length, 1);
    } finally {
      done();
    }
  },
);

NodeTest.test("a switch that can't be undone keeps the new folder its links point into", () => {
  const { home, binDir, npm, proc, done } = homeWithOpenCode();
  try {
    // opencode2's new link can't be made, and opencode's way back is blocked too.
    for (const blocked of [".opencode2.new", ".opencode.old"]) {
      NodeFS.mkdirSync(NodePath.join(binDir, blocked));
      NodeFS.writeFileSync(NodePath.join(binDir, blocked, "x"), "");
    }
    NodeAssert.throws(() => update(opencode, { home, npm, proc }));
    NodeAssert.match(NodeFS.readlinkSync(NodePath.join(binDir, "opencode")), /opencode-2\.4\.6-/);
    NodeAssert.equal(answer(NodePath.join(binDir, "opencode")), "opencode v2.4.6");
    NodeAssert.equal(answer(NodePath.join(binDir, "opencode2")), "opencode v2.4.5");
    // Once the way is clear, the next run brings opencode2 to the version opencode runs.
    for (const blocked of [".opencode2.new", ".opencode.old"])
      NodeFS.rmSync(NodePath.join(binDir, blocked), { recursive: true });
    NodeAssert.equal(update(opencode, { home, npm, proc }), true);
    NodeAssert.equal(
      NodeFS.readlinkSync(NodePath.join(binDir, "opencode2")),
      NodeFS.readlinkSync(NodePath.join(binDir, "opencode")),
    );
    NodeAssert.equal(answer(NodePath.join(binDir, "opencode2")), "opencode v2.4.6");
  } finally {
    done();
  }
});

NodeTest.test(
  "a failed repair of the linked version leaves the live folder and its link as they were",
  () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "home-"));
    try {
      const liveBin = NodePath.join(
        home,
        ".local/lib/agents/opencode-2.4.5/node_modules/@opencode/cli/bin",
      );
      NodeFS.mkdirSync(liveBin, { recursive: true });
      // The live command stops answering, so the version a repair takes is the one that's linked.
      NodeFS.writeFileSync(NodePath.join(liveBin, "opencode.exe"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      NodeFS.mkdirSync(NodePath.join(home, ".local/bin"));
      const link = "../lib/agents/opencode-2.4.5/node_modules/@opencode/cli/bin/opencode.exe";
      NodeFS.symlinkSync(link, NodePath.join(home, ".local/bin/opencode"));
      // An npm that names 2.4.5 and then can't install anything.
      const npm = NodePath.join(home, "npm");
      NodeFS.writeFileSync(
        npm,
        `#!/bin/sh\n[ "$1" = view ] && { echo '{"latest":"2.4.5"}'; exit 0; }\necho offline >&2\nexit 1\n`,
        { mode: 0o755 },
      );
      const proc = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "proc-"));
      try {
        NodeAssert.equal(update(opencode, { home, npm, proc }), false);
      } finally {
        NodeFS.rmSync(proc, { recursive: true, force: true });
      }
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(liveBin, "opencode.exe")));
      NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(home, ".local/bin/opencode")), link);
      NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(home, ".local/lib/agents")), [
        "opencode-2.4.5",
      ]);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "a version that answers from its folder but not through the live link is switched back and removed",
  () => {
    // Answers as 2.4.6 when run from its own folder, not when run through ~/.local/bin.
    const standIn =
      '#!/bin/sh\ncase "$0" in */.local/bin/*) exit 1 ;; esac\necho "opencode v2.4.6"\n';
    const { home, binDir, oldLink, npm, proc, done } = homeWithOpenCode({ standIn });
    try {
      NodeAssert.equal(update(opencode, { home, npm, proc }), false);
      for (const name of ["opencode", "opencode2"])
        NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(binDir, name)), oldLink);
      NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(home, ".local/lib/agents")), []);
    } finally {
      done();
    }
  },
);

NodeTest.test("every command a switch moves must answer, not the main one alone", () => {
  // opencode answers as 2.4.6; opencode2, the same file by another name, doesn't.
  const standIn = '#!/bin/sh\ncase "$0" in */opencode2) exit 1 ;; esac\necho "opencode v2.4.6"\n';
  const { home, binDir, oldLink, npm, proc, done } = homeWithOpenCode({ standIn });
  try {
    NodeAssert.equal(update(opencode, { home, npm, proc }), false);
    for (const name of ["opencode", "opencode2"])
      NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(binDir, name)), oldLink);
    NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.join(home, ".local/lib/agents")), []);
  } finally {
    done();
  }
});

NodeTest.test(
  "a current agent's other command is brought back to its file, or reported if it won't answer",
  () => {
    const { home, binDir, npm, proc, done } = homeWithOpenCode();
    try {
      NodeAssert.equal(update(opencode, { home, npm, proc }), true);
      const declared = NodeFS.readlinkSync(NodePath.join(binDir, "opencode"));
      const file = NodePath.resolve(binDir, declared);
      // opencode2 moved onto another file of the package, one that doesn't answer: brought back to the declared one.
      NodeFS.writeFileSync(`${file}.other`, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      NodeFS.rmSync(NodePath.join(binDir, "opencode2"));
      NodeFS.symlinkSync(`${declared}.other`, NodePath.join(binDir, "opencode2"));
      NodeAssert.equal(update(opencode, { home, npm, proc }), true);
      NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(binDir, "opencode2")), declared);
      // The declared file itself stops answering by that name: the run says so and fails.
      NodeFS.writeFileSync(
        file,
        '#!/bin/sh\ncase "$0" in */opencode2) exit 1 ;; esac\necho "opencode v2.4.6"\n',
      );
      NodeAssert.equal(update(opencode, { home, npm, proc }), false);
    } finally {
      done();
    }
  },
);

NodeTest.test("a folder one of the agent's commands still runs from is never pruned", () => {
  // A release that no longer declares opencode2: the alias stays where it was, and so does what it runs.
  const { home, binDir, npm, proc, done } = homeWithOpenCode({ declares: ["opencode"] });
  try {
    const agents = NodePath.join(home, ".local/lib/agents");
    for (const old of ["opencode-2.4.4-kept", "opencode-2.4.4-spare"]) {
      const bin = NodePath.join(agents, old, "node_modules/@opencode/cli/bin");
      NodeFS.mkdirSync(bin, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(bin, "opencode.exe"),
        '#!/bin/sh\necho "opencode v2.4.4"\n',
        {
          mode: 0o755,
        },
      );
    }
    const alias = "../lib/agents/opencode-2.4.4-kept/node_modules/@opencode/cli/bin/opencode.exe";
    NodeFS.rmSync(NodePath.join(binDir, "opencode2"));
    NodeFS.symlinkSync(alias, NodePath.join(binDir, "opencode2"));
    NodeAssert.equal(update(opencode, { home, npm, proc }), true);
    NodeAssert.match(NodeFS.readlinkSync(NodePath.join(binDir, "opencode")), /opencode-2\.4\.6-/);
    NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(binDir, "opencode2")), alias);
    NodeAssert.equal(answer(NodePath.join(binDir, "opencode2")), "opencode v2.4.4");
    const left = NodeFS.readdirSync(agents);
    NodeAssert.ok(left.includes("opencode-2.4.4-kept"));
    NodeAssert.ok(!left.includes("opencode-2.4.4-spare"));
    // Later runs find the agent current: the alias its package no longer declares isn't held to its version.
    NodeAssert.equal(update(opencode, { home, npm, proc }), true);
    NodeAssert.equal(answer(NodePath.join(binDir, "opencode2")), "opencode v2.4.4");
  } finally {
    done();
  }
});

NodeTest.test("the updater runs by its unit only: alone it refuses and says how", () => {
  const alone = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(import.meta.dirname, "agents-update.mjs")],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
  );
  NodeAssert.equal(alone.status, 2);
  NodeAssert.match(alone.stdout, /systemctl start invz-<zone>-agents\.service/);
  NodeAssert.ok(read("invz-agents.service").split("\n").includes(`Environment=${BY_ITS_UNIT}=1`));
});

NodeTest.test("a pause taken while a run goes holds from the next agent on", () => {
  const { home, binDir, oldLink, npm, proc, done } = homeWithOpenCode();
  try {
    const pause = NodePath.join(home, "agents-paused");
    NodeFS.writeFileSync(pause, "");
    NodeAssert.equal(update(opencode, { home, npm, proc, pause }), true);
    NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(binDir, "opencode")), oldLink);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(home, ".local/lib/agents")), false);
    // Nor are commands lined up: opencode current, opencode2 left behind, and paused: opencode2 stays where it is.
    NodeFS.rmSync(pause);
    NodeAssert.equal(update(opencode, { home, npm, proc, pause }), true);
    NodeFS.rmSync(NodePath.join(binDir, "opencode2"));
    NodeFS.symlinkSync(oldLink, NodePath.join(binDir, "opencode2"));
    NodeFS.writeFileSync(pause, "");
    NodeAssert.equal(update(opencode, { home, npm, proc, pause }), true);
    NodeAssert.equal(NodeFS.readlinkSync(NodePath.join(binDir, "opencode2")), oldLink);
  } finally {
    done();
  }
});

const service = new Map(
  read("invz-agents.service")
    .split("\n")
    .filter((line) => /^[A-Z][A-Za-z]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
);

for (const [key, value] of [
  ["User", "invz-@ZONE@"],
  ["Type", "oneshot"],
  ["ExecStart", "/opt/invz-@ZONE@/node/bin/node /opt/invz-@ZONE@/agents-update.mjs"],
  ["Requires", "invz-@ZONE@-egress.service"],
  ["Nice", "19"],
  ["IOSchedulingClass", "idle"],
  ["NoNewPrivileges", "yes"],
  ["CapabilityBoundingSet", ""],
  ["ProtectSystem", "strict"],
  ["ProtectHome", "tmpfs"],
  ["ReadWritePaths", "/home/invz-@ZONE@"],
  [
    "IPAddressDeny",
    "127.0.0.0/8 ::1/128 169.254.0.0/16 fe80::/10 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16 fc00::/7",
  ],
  ["IPAddressAllow", "127.0.0.53"],
] as const)
  NodeTest.test(`the agents' unit says ${key}=${value}`, () => {
    NodeAssert.equal(service.get(key), value);
  });

NodeTest.test(
  "the unit's deadline holds every agent's worst case, so it never stops a run mid-switch",
  () => {
    const limit = /^(\d+)min$/.exec(service.get("TimeoutStartSec") ?? "");
    NodeAssert.ok(limit);
    NodeAssert.ok(Number(limit[1]) * 60_000 >= AGENTS.length * AGENT_BUDGET_MS);
  },
);

NodeTest.test("the agents' timer runs every six hours and catches up on a run it missed", () => {
  const timer = read("invz-agents.timer").split("\n");
  NodeAssert.ok(timer.includes("OnCalendar=*-*-* 00/6:00:00"));
  NodeAssert.ok(timer.includes("Persistent=true"));
});

NodeTest.test(
  "zone setup gives the zone its own updater, root's, once its egress rule is in",
  () => {
    const setup = read("setup.sh");
    const install = setup.indexOf(
      'install -m 644 "$HERE/agents-update.mjs" "$ZONE_BASE/agents-update.mjs"',
    );
    NodeAssert.ok(install > 0);
    const egress = setup.indexOf('nft list table inet "$ZONE_TABLE" > /dev/null');
    NodeAssert.ok(egress >= 0, "setup checks the zone's egress table");
    NodeAssert.ok(egress < install, "and before the updater goes in");
    NodeAssert.ok(!setup.includes("/usr/local/lib/invz/agents-update.mjs"));
    NodeAssert.match(setup, /systemctl enable "invz-\$INVAPP_ZONE-agents\.timer"/);
  },
);

NodeTest.test(
  "setup always runs the agents' timer; a pause is the zone's own file, which every run honours",
  () => {
    const setup = read("setup.sh");
    NodeAssert.ok(!setup.includes("agents-timer-started"));
    NodeAssert.match(
      setup,
      /systemctl enable "invz-\$INVAPP_ZONE-agents\.timer"\nsystemctl restart "invz-\$INVAPP_ZONE-agents\.timer"/,
    );
    const unit = read("invz-agents.service").split("\n");
    NodeAssert.ok(unit.includes(`Environment=${PAUSED}=/etc/invz-@ZONE@/agents-paused`));
    const pause = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pause-"));
    try {
      const file = NodePath.join(pause, "agents-paused");
      NodeFS.writeFileSync(file, "");
      const paused = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "agents-update.mjs")],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", [BY_ITS_UNIT]: "1", [PAUSED]: file },
        },
      );
      NodeAssert.equal(paused.status, 0);
      NodeAssert.match(paused.stdout, /paused .*: nothing updated/);
    } finally {
      NodeFS.rmSync(pause, { recursive: true, force: true });
    }
  },
);

NodeTest.test("each run checks the zone's egress table is there, as the zone's server does", () => {
  const unit = read("invz-agents.service").split("\n");
  NodeAssert.ok(unit.includes("ExecStartPre=+/usr/sbin/nft list table inet invz_@ZONE@"));
  NodeAssert.ok(
    read("invz.service")
      .split("\n")
      .includes("ExecStartPre=+/usr/sbin/nft list table inet invz_@ZONE@"),
  );
});
