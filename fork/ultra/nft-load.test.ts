// Run: node --test fork/ultra/nft-load.test.ts
// The zones' and runners' nft rules load only through fork/ultra/nft-load.sh, which refuses any rule whose user or cgroup
// match could hold root, a system account, nothing, or a whole slice (on 3 Dec a rule built from a unit's uid 0 walled root).
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const GUARD = NodePath.join(import.meta.dirname, "nft-load.sh");
const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-nft-load-"));
NodeTest.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));

let count = 0;
function validate(rules: string) {
  const file = NodePath.join(dir, `rules-${count++}.nft`);
  NodeFS.writeFileSync(
    file,
    `table inet t {\n  chain out {\n    type filter hook output priority 0; policy accept;\n${rules}\n  }\n}\n`,
  );
  return NodeChildProcess.spawnSync("bash", [GUARD, "--validate", file], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin" },
  });
}

for (const [why, rule] of [
  ["a user's uid", "    meta skuid 1010 goto confined"],
  [
    "a unit's cgroup, two levels deep",
    '    socket cgroupv2 level 2 "system.slice/invz-inv2a.service" accept',
  ],
  [
    "a zone's loopback pair: its own cgroup accepted, the rest of its marked traffic refused",
    '    iifname "lo" ct mark 0x7a0003f2 ct direction original socket cgroupv2 level 2 "system.slice/invz-inv2a.service" accept\n    iifname "lo" ct mark 0x7a0003f2 ct direction original reject',
  ],
  ["no user or cgroup match at all", '    oifname "lo" accept'],
  [
    "a comment that names root, after a rule that doesn't",
    "    meta skuid 1010 goto confined # not meta skuid 0",
  ],
] as const)
  NodeTest.test(`${why} is loaded`, () => {
    const run = validate(rule);
    NodeAssert.equal(run.status, 0, run.stderr);
  });

for (const [why, rule, said] of [
  ["root by uid", "    meta skuid 0 goto confined", /id 0: root or a system account/],
  ["root by name", '    meta skuid "root" goto confined', /id 0: root or a system account/],
  ["a system account", "    meta skuid 999 goto confined", /id 999: root or a system account/],
  [
    "an empty user (a name built from nothing)",
    "    meta skuid  goto confined",
    /give the user as a uid or a quoted name/,
  ],
  [
    "an empty quoted user",
    '    meta skuid "" goto confined',
    /give the user as a uid or a quoted name/,
  ],
  ["a user that doesn't exist", '    meta skuid "invz-" goto confined', /no such user/],
  [
    "a set of users",
    "    meta skuid { 1007, 1008 } goto confined",
    /name each user in a rule of its own/,
  ],
  [
    "a negated user (everyone else, root among them)",
    "    meta skuid != 1010 drop",
    /a negated user or group match/,
  ],
  [
    "a negated user, even with accept",
    "    meta skuid != 1010 accept",
    /a negated user or group match/,
  ],
  [
    "a negated cgroup (no cgroup at its level, init.scope's sockets, passes it)",
    '    socket cgroupv2 level 2 != "system.slice/invz-inv2a.service" reject',
    /a negated cgroup match lets through every socket with no cgroup at its level/,
  ],
  [
    "a negated cgroup, even with a ct mark match beside it",
    '    ct mark 0x7a0003f2 socket cgroupv2 level 2 != "system.slice/invz-inv2a.service" reject',
    /a negated cgroup match/,
  ],
  [
    "a quoted # that would hide a rule from a guard reading comments naively",
    '    log prefix "#" meta skuid 0 drop',
    /id 0: root or a system account/,
  ],
  [
    "two rules on one line, the second unbounded",
    "    meta skuid 1010 accept; meta skuid 0 drop",
    /id 0: root or a system account/,
  ],
  [
    "ct mark 0, which unmarked traffic carries",
    "    ct mark 0 reject",
    /ct mark 0: every unmarked connection/,
  ],
  ["root, written without spaces", "    meta skuid==0 drop", /id 0: root or a system account/],
  ["root, quoted without a space", '    meta skuid"root" drop', /id 0: root or a system account/],
  [
    "a set of users, braced without a space",
    "    meta skuid{0} drop",
    /name each user in a rule of its own/,
  ],
  ["a set of marks, braced without a space", "    ct mark{0} reject", /ct mark '\{'/],
  [
    "a uid with a leading 0 (octal to nft: 512)",
    "    meta skuid 01000 drop",
    /a uid with a leading 0 is octal/,
  ],
  [
    "ct mark 0, written without spaces",
    "    ct mark==0 reject",
    /ct mark 0: every unmarked connection/,
  ],
  [
    "a user with a mask after it (it can fold to 0)",
    "    meta skuid 1010 & 0 drop",
    /with an operator after it/,
  ],
  ["a mark with a mask after it", "    ct mark 1 & 0 reject", /a masked ct mark match/],
  ["a range of users", "    meta skuid < 1000 drop", /skuid < 1000: a negated user or group match/],
  [
    "ct mark 0 across a continued line",
    "    ct \\\n    mark 0 reject",
    /ct mark 0: every unmarked connection/,
  ],
  [
    "a negated ct mark",
    "    ct mark != 0x7a0003f2 reject",
    /ct mark != 0x7a0003f2: it holds every other connection/,
  ],
  ["a masked ct mark", "    ct mark and 0xff == 0x1 reject", /a masked ct mark match/],
  [
    "a whole slice",
    '    socket cgroupv2 level 1 "system.slice" accept',
    /a whole slice or the root/,
  ],
  [
    "a path shallower than its level",
    '    socket cgroupv2 level 2 "system.slice" accept',
    /isn't 2 levels deep/,
  ],
  ["an empty cgroup path", '    socket cgroupv2 level 2 "" accept', /cgroupv2 path ''/],
] as const)
  NodeTest.test(`${why} is refused`, () => {
    const run = validate(rule);
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(run.stderr, /nft-load: refused/);
    NodeAssert.match(run.stderr, said);
  });

NodeTest.test("a zone's rules load through the guard alone", () => {
  for (const unit of ["invz-egress.service", "invz.service"]) {
    const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, unit), "utf8");
    NodeAssert.doesNotMatch(text, /nft (-f|--file)/, `${unit} loads a rule file without the guard`);
  }
  const egress = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "invz-egress.service"),
    "utf8",
  );
  NodeAssert.match(
    egress,
    /^ExecStart=\/usr\/local\/sbin\/invz-nft-load \/etc\/invz-@ZONE@\/egress\.nft$/m,
  );
  const setup = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "setup.sh"), "utf8");
  NodeAssert.match(setup, /invz-nft-load --validate/);
  // A rule file is checked before it takes the place of the one the units load.
  const checked = setup.indexOf('invz-nft-load --validate "$ZONE_ETC/.$rules.nft"');
  const placed = setup.indexOf('mv "$ZONE_ETC/.$rules.nft" "$ZONE_ETC/$rules.nft"');
  NodeAssert.ok(
    checked >= 0 && placed > checked,
    "setup.sh checks each rule before moving it into place",
  );
});

NodeTest.test(
  "a zone's loopback rule is one the guard loads, and checks the mark its egress rule sets",
  () => {
    const render = (name: string) =>
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8")
        .replaceAll("@ZONE@", "inv2a")
        .replaceAll("@PORT@", "7490")
        .replaceAll("@MARK@", "0x7a0003f2");
    const loopback = NodePath.join(dir, "loopback.nft");
    NodeFS.writeFileSync(loopback, render("invz-loopback.nft"));
    const run = NodeChildProcess.spawnSync("bash", [GUARD, "--validate", loopback], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
    NodeAssert.equal(run.status, 0, run.stderr);
    NodeAssert.match(
      render("invz-loopback.nft"),
      /ct mark 0x7a0003f2 ct state new socket cgroupv2 level 2 "system\.slice\/invz-inv2a\.service" accept\n\s*iifname "lo" ct mark 0x7a0003f2 ct state new reject/,
    );
    const marks =
      render("invz-egress.nft").match(/tcp dport 32768-60999 ct mark set 0x7a0003f2 accept/g) ?? [];
    NodeAssert.equal(
      marks.length,
      2,
      "both of the egress rule's ephemeral loopback accepts set the zone's mark",
    );
    const unit = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "invz.service"), "utf8");
    NodeAssert.match(
      unit,
      /^ExecStartPre=\+\/usr\/local\/sbin\/invz-nft-load \/etc\/invz-@ZONE@\/loopback\.nft$/m,
    );
  },
);

NodeTest.test(
  "a file that includes another is refused: the rules checked are the rules loaded",
  () => {
    const inner = NodePath.join(dir, "inner.nft");
    NodeFS.writeFileSync(
      inner,
      "table inet t { chain out { type filter hook output priority 0; meta skuid 0 drop; } }\n",
    );
    const outer = NodePath.join(dir, "outer.nft");
    NodeFS.writeFileSync(outer, `include "${inner}"\n`);
    const run = NodeChildProcess.spawnSync("bash", [GUARD, "--validate", outer], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(run.stderr, /it includes a file: every rule must be in the file checked/);
    // After another statement on the same line too.
    NodeFS.writeFileSync(outer, `table inet harmless {}; include "${inner}"\n`);
    const after = NodeChildProcess.spawnSync("bash", [GUARD, "--validate", outer], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin" },
    });
    NodeAssert.equal(after.status, 1);
    NodeAssert.match(after.stderr, /it includes a file/);
  },
);

NodeTest.test(
  "a release refuses a zone set up before its loopback rule, before it writes the unit",
  () => {
    const release = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "..", "release-ultra.sh"),
      "utf8",
    );
    const asked = release.indexOf(
      "test -x /usr/local/sbin/invz-nft-load && test -f $ZONE_ETC/loopback.nft",
    );
    const written = release.indexOf("fork/ultra/invz.service |");
    NodeAssert.ok(
      asked >= 0 && written > asked,
      "release-ultra.sh asks for the guard and the rule before writing the unit",
    );
    const root = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "release.sh"), "utf8");
    NodeAssert.match(
      root,
      /\[ -x \/usr\/local\/sbin\/invz-nft-load \] && \[ -f "\$ZONE_ETC\/loopback\.nft" \]/,
    );
  },
);
