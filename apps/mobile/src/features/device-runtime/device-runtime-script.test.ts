import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const SCRIPT = NodeFS.readFileSync(
  NodePath.join(
    import.meta.dirname,
    "../../../modules/t3-device-runtime/android/src/main/assets/device-runtime-setup.sh",
  ),
  "utf8",
);

// Newest first, as GitHub lists them. The newest published nightly has no arm64 server.
const RELEASES = JSON.stringify([
  {
    tag_name: "v0.1.5-nightly.20261212.5",
    draft: true,
    assets: [{ name: "t3-0.1.5-nightly.20261212.5-linux-arm64.tar.gz" }],
  },
  { tag_name: "v0.1.5", assets: [{ name: "t3-0.1.5-linux-arm64.tar.gz" }] },
  {
    tag_name: "v0.1.4-nightly.20261212.4",
    assets: [{ name: "t3-0.1.4-nightly.20261212.4-linux-x64.tar.gz" }],
  },
  {
    tag_name: "v0.1.3-nightly.20261212.3",
    assets: [
      { name: "t3-0.1.3-nightly.20261212.3-linux-arm64.tar.gz" },
      { name: "t3-0.1.3-nightly.20261212.3-linux-x64.tar.gz" },
    ],
  },
]);

// Exercise the bundled installer with a local release archive.
const INSTALLER = NodePath.join(import.meta.dirname, "../../../../../scripts/install.sh");

interface Guest {
  readonly root: string;
  readonly home: string;
  readonly log: string;
  run(step: string, ...args: string[]): string;
  version(name: string): string;
  link(version: string): void;
  [Symbol.dispose](): void;
}

function writeExecutable(path: string, body: string) {
  NodeFS.writeFileSync(path, body, { mode: 0o755 });
}

function makeGuest(): Guest {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-device-runtime-"));
  const home = NodePath.join(root, "root");
  const bin = NodePath.join(root, "bin");
  const log = NodePath.join(root, "calls.log");
  NodeFS.mkdirSync(home);
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(log, "");
  NodeFS.writeFileSync(NodePath.join(root, "releases.json"), RELEASES);
  const stem = "t3-0.1.3-nightly.20261212.3-linux-arm64";
  const archive = NodePath.join(root, stem + ".tar.gz");
  NodeFS.mkdirSync(NodePath.join(root, stem));
  writeExecutable(NodePath.join(root, stem, "t3"), "#!/bin/sh\necho 0.1.3-nightly.20261212.3\n");
  NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", root, stem]);
  const digest = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(archive)).digest("hex");
  NodeFS.writeFileSync(NodePath.join(root, "SHA256SUMS"), digest + "  " + stem + ".tar.gz\n");
  writeExecutable(
    NodePath.join(bin, "uname"),
    '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo aarch64; fi\n',
  );
  writeExecutable(
    NodePath.join(bin, "curl"),
    `#!/bin/sh
case "$*" in
  *api.github.com*) cat "${root}/releases.json" ;;
  *github.com/tebiggs/t3code/releases/download/v0.1.3-nightly.20261212.3/*)
    while [ "$1" != "-o" ]; do shift; done
    cp "${root}/$(basename "$2")" "$2" || exit 1
    echo 200 ;;
  *) exit 22 ;;
esac
`,
  );
  writeExecutable(
    NodePath.join(bin, "node"),
    `#!/bin/sh
if [ "$1" = --version ]; then echo v24.22.1; else exec "${process.execPath}" "$@"; fi
`,
  );
  writeExecutable(NodePath.join(bin, "apt-get"), `#!/bin/sh\necho "apt-get $*" >> "$STUB_LOG"\n`);
  writeExecutable(
    NodePath.join(bin, "claude"),
    `#!/bin/sh
case "$*" in
  --version) echo "2.1.308 (Claude Code)" ;;
  "auth status --json") echo '{"loggedIn": true, "subscriptionType": "max"}' ;;
esac
`,
  );
  const versions = NodePath.join(home, ".t3/runtime/versions");
  return {
    root,
    home,
    log,
    run(step, ...args) {
      return NodeChildProcess.execFileSync("bash", ["-s", "--", step, ...args], {
        input: SCRIPT,
        encoding: "utf8",
        env: {
          NODE_ENV: "test",
          T3_INSTALLER: INSTALLER,
          T3_DOWNLOADS: root,
          HOME: home,
          PATH: `${bin}:/usr/bin:/bin`,
          STUB_LOG: log,
          CLAUDE_LIST: NodePath.join(root, "claude-code.list"),
          CLAUDE_MANAGED: NodePath.join(root, "claude-code"),
        },
      });
    },
    version(name) {
      return NodePath.join(versions, name);
    },
    link(version) {
      NodeFS.mkdirSync(NodePath.join(versions, version), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(versions, version, ".install-complete"), version);
      writeExecutable(NodePath.join(versions, version, "t3"), "#!/bin/sh\nexit 0\n");
      NodeFS.mkdirSync(NodePath.join(home, ".local/bin"), { recursive: true });
      NodeFS.rmSync(NodePath.join(home, ".local/bin/t3"), { force: true });
      NodeFS.symlinkSync(
        NodePath.join(versions, version, "t3"),
        NodePath.join(home, ".local/bin/t3"),
      );
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("device-runtime-setup.sh", () => {
  it("installs the fork's newest release that has a server for this CPU", () => {
    using guest = makeGuest();
    guest.run("t3");
    expect(guest.run("status")).toContain("t3_version=0.1.3-nightly.20261212.3");
    expect(guest.run("t3")).toContain("T3 Code 0.1.3-nightly.20261212.3 is already installed.");
  });

  it("keeps the build the server may still run and deletes older ones", () => {
    using guest = makeGuest();
    guest.link("keep-me");
    guest.link("0.1.1");
    guest.link("0.1.2-nightly.20261212.2");
    guest.run("t3");
    expect(NodeFS.existsSync(guest.version("0.1.1"))).toBe(true);
    // A second update before a successful restart must keep the same fallback.
    guest.link("0.1.4-nightly.20261212.4");
    guest.link("0.1.3-nightly.20261212.3");
    NodeFS.writeFileSync(
      NodePath.join(guest.root, "releases.json"),
      RELEASES.replace(
        "0.1.4-nightly.20261212.4-linux-x64",
        "0.1.4-nightly.20261212.4-linux-arm64",
      ),
    );
    guest.run("t3");
    guest.run("confirm", "0.1.2-nightly.20261212.2");
    expect(NodeFS.existsSync(guest.version("0.1.1"))).toBe(true);
    guest.run("confirm", "0.1.4-nightly.20261212.4");
    expect(guest.run("status")).toContain("previous_version=0.1.2-nightly.20261212.2");
    expect(NodeFS.existsSync(guest.version("0.1.4-nightly.20261212.4"))).toBe(true);
    expect(NodeFS.existsSync(guest.version("0.1.3-nightly.20261212.3"))).toBe(false);
    expect(NodeFS.existsSync(guest.version("0.1.2-nightly.20261212.2"))).toBe(true);
    expect(NodeFS.existsSync(guest.version("0.1.1"))).toBe(false);
    expect(NodeFS.existsSync(guest.version("keep-me"))).toBe(true);
    const runtime = NodePath.join(guest.home, ".t3/runtime");
    const fallback = NodePath.join(runtime, "phone-previous");
    expect(NodeFS.readFileSync(NodePath.join(runtime, "launchers"), "utf8").split("\n")).toContain(
      fallback,
    );
    expect(NodeFS.realpathSync(fallback)).toBe(
      NodePath.join(guest.version("0.1.2-nightly.20261212.2"), "t3"),
    );
  });

  it("requires the previous server to accept the current database before restoring it", () => {
    using guest = makeGuest();
    guest.link("0.1.2-nightly.20261212.2");
    guest.run("t3");
    const userdata = NodePath.join(guest.home, ".t3/userdata");
    NodeFS.mkdirSync(userdata);
    NodeFS.writeFileSync(NodePath.join(userdata, "statev2.sqlite"), "");
    const previous = NodePath.join(guest.version("0.1.2-nightly.20261212.2"), "t3");
    writeExecutable(
      previous,
      `#!/bin/sh
echo '{"status":"blocked","reason":"Newer migrations"}'`,
    );
    expect(() => guest.run("restore")).toThrow("Newer migrations");
    expect(guest.run("status")).toContain("t3_version=0.1.3-nightly.20261212.3");
    writeExecutable(
      previous,
      `#!/bin/sh
echo '{"status":"ready","version":"0.1.2-nightly.20261212.2","launcherProtocol":4}'`,
    );
    guest.run("restore");
    expect(guest.run("status")).toContain("t3_version=0.1.2-nightly.20261212.2");
  });

  it("updates a launcher backed by a proot link and keeps the previous build", () => {
    using guest = makeGuest();
    const version = "0.1.2-nightly.20261212.2";
    guest.link(version);
    const launcher = NodePath.join(guest.home, ".local/bin/t3");
    const backing = NodePath.join(guest.root, "backing");
    writeExecutable(backing, `#!/bin/sh\nexec '${guest.version(version)}/t3' "$@"\n`);
    NodeFS.unlinkSync(launcher);
    NodeFS.symlinkSync(backing, launcher);
    expect(guest.run("server-version")).toContain(`t3_version=${version}`);
    guest.run("t3");
    expect(guest.run("server-version")).toContain(`previous_version=${version}`);
  });

  it("downloads nothing when the newest build is already installed", () => {
    using guest = makeGuest();
    guest.link("0.1.3-nightly.20261212.3");
    expect(guest.run("t3")).toContain("T3 Code 0.1.3-nightly.20261212.3 is already installed.");
    expect(NodeFS.readFileSync(guest.log, "utf8")).toBe("");
  });

  it.each([
    { settings: {}, channel: "latest" },
    {
      settings: { ".claude/settings.json": '{ "autoUpdatesChannel": "stable" }' },
      channel: "stable",
    },
    {
      settings: {
        ".claude/settings.json": '{"autoUpdatesChannel":"stable"}',
        "claude-code/managed-settings.json": "{}",
        "claude-code/managed-settings.d/10-channel.json": '{\n  "autoUpdatesChannel": "latest"\n}',
      },
      channel: "latest",
    },
  ])("upgrades Claude Code from the $channel apt repository its settings pick", (row) => {
    using guest = makeGuest();
    for (const [file, text] of Object.entries(row.settings)) {
      const path = NodePath.join(file.startsWith(".claude") ? guest.home : guest.root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, text);
    }
    guest.run("upgrade-claude-code");
    expect(NodeFS.readFileSync(NodePath.join(guest.root, "claude-code.list"), "utf8")).toBe(
      `deb [signed-by=/etc/apt/keyrings/claude-code.asc] https://downloads.claude.ai/claude-code/apt/${row.channel} ${row.channel} main\n`,
    );
    expect(NodeFS.readFileSync(guest.log, "utf8")).toContain(
      "apt-get install -y --only-upgrade claude-code",
    );
  });

  it("verifies Downloads inside the guest and leaves no probe behind", () => {
    using guest = makeGuest();
    const before = NodeFS.readdirSync(guest.root);
    guest.run("storage");
    expect(NodeFS.readdirSync(guest.root)).toEqual(before);
  });

  it("keeps server status available when Claude is signed out or its probe fails", () => {
    using guest = makeGuest();
    guest.link("0.1.3");
    const claude = NodePath.join(guest.root, "bin/claude");
    writeExecutable(
      claude,
      `#!/bin/sh
if [ "$1" = "auth" ]; then echo '{"loggedIn":false}'; exit 1; fi
`,
    );
    const signedOut = guest.run("status");
    expect(signedOut).toContain("claude_signed_in=false");
    expect(signedOut).toContain("t3_version=0.1.3");
    writeExecutable(claude, "#!/bin/sh\nexit 1\n");
    expect(guest.run("status")).toContain("claude_signed_in=unknown");
  });

  it("recognizes installed agents without signing in or returning Muse credentials", () => {
    using guest = makeGuest();
    const config = NodePath.join(guest.home, ".config/muse");
    NodeFS.mkdirSync(config, { recursive: true });
    const auth = NodePath.join(config, "auth.json");
    writeExecutable(NodePath.join(guest.root, "bin/codex"), "#!/bin/sh\nexit 1\n");
    writeExecutable(
      NodePath.join(guest.root, "bin/muse"),
      `#!/bin/sh
[ "$MUSE_NO_AUTO_UPDATE" = 1 ] && [ "$1" = --version ] && echo "Muse 1.0"
`,
    );
    NodeFS.writeFileSync(auth, '{"providers":{"meta":null}}');
    expect(guest.run("status")).not.toContain("muse_saved_login=true");
    NodeFS.writeFileSync(
      auth,
      '{"providers":{"meta":{"mechanism":"oauth","access_token":"private-value"}}}',
    );
    const status = guest.run("status");
    expect(status).toContain("codex_installed=true");
    expect(status).toContain("muse_version=Muse 1.0");
    expect(status).toContain("muse_saved_login=true");
    expect(status).not.toContain("private-value");
  });

  it("reports versions and the Claude sign-in for the app", () => {
    using guest = makeGuest();
    guest.link("0.1.3-nightly.20261212.3");
    expect(guest.run("status").trim().split("\n")).toEqual([
      "node_version=24.22.1",
      "claude_version=2.1.308",
      "claude_signed_in=true",
      "claude_plan=max",
      "t3_version=0.1.3-nightly.20261212.3",
      "previous_version=",
    ]);
  });
});
