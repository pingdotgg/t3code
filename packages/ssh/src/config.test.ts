import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { DesktopDiscoveredSshHostSchema } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";

import { discoverSshHosts, parseKnownHosts } from "./config.ts";

function makeTempHomeDir() {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-test-" });
  });
}

describe("ssh config", () => {
  it.effect("discovers ssh config hosts across included files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(path.join(sshDir, "config.d"), { recursive: true });
      yield* fs.makeDirectory(path.join(sshDir, "teams", "one"), { recursive: true });
      const blockedDir = path.join(sshDir, "teams", "blocked");
      yield* fs.makeDirectory(blockedDir);
      yield* fs.chmod(blockedDir, 0o000);
      yield* Effect.addFinalizer(() => fs.chmod(blockedDir, 0o755).pipe(Effect.ignore));
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        [
          "Host devbox devbox-admin",
          "  HostName 'devbox.example.com'",
          "Host=equalsbox",
          "Host *",
          "Include=config.d/*.conf",
          "Include teams/*/*.conf",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(sshDir, "teams", "one", "hosts.conf"),
        "Host fixture\n  HostName fixture.example.com\n",
      );
      yield* fs.writeFileString(
        path.join(sshDir, "config.d", "team.conf"),
        [
          "Host staging",
          "  HostName staging.example.com",
          "Host *",
          "  ServerAliveInterval 30",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(sshDir, "known_hosts"),
        [
          "devbox.example.com ssh-ed25519 AAAA",
          "staging.example.com ssh-ed25519 AAAA",
          "known.example.com ssh-ed25519 AAAA",
          "|1|hashed|entry ssh-ed25519 AAAA",
          "[bastion.example.com]:2222 ssh-ed25519 AAAA",
          "",
        ].join("\n"),
      );

      const hosts = yield* discoverSshHosts({ homeDir });
      assert.deepEqual(hosts, [
        {
          alias: "bastion.example.com",
          hostname: "bastion.example.com",
          username: null,
          port: 2222,
          source: "known-hosts",
        },
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "devbox-admin",
          hostname: "devbox.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "equalsbox",
          hostname: "equalsbox",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "fixture",
          hostname: "fixture.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "known.example.com",
          hostname: "known.example.com",
          username: null,
          port: null,
          source: "known-hosts",
        },
        {
          alias: "staging",
          hostname: "staging.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps config port hints separate from explicit known_hosts ports across IPC", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const dir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(dir);
      yield* fs.writeFileString(
        path.join(dir, "config"),
        "Host box\n HostName box.example\n Port 2222\nHost *.lab\n Port 2200\n",
      );
      yield* fs.writeFileString(
        path.join(dir, "known_hosts"),
        [
          "[box]:2222",
          "[box.example]:2222",
          "[box]:2223",
          "[box]:2223",
          "other.lab",
          "[other.lab]:22",
        ]
          .map((name) => name + " ssh-ed25519 AAAA")
          .join("\n"),
      );
      const hosts = yield* discoverSshHosts({ homeDir });
      const schema = Schema.Array(DesktopDiscoveredSshHostSchema);
      const encoded = yield* Schema.encodeEffect(schema)(hosts);
      const decoded = yield* Schema.decodeEffect(schema)(encoded);
      assert.deepEqual(
        decoded.map((h) => [h.source, h.alias, h.hostname, h.port, h.configuredPort]),
        [
          ["ssh-config", "box", "box.example", null, 2222],
          ["known-hosts", "box", "box", 2223, 2222],
          ["known-hosts", "other.lab", "other.lab", null, 2200],
          ["known-hosts", "other.lab", "other.lab", 22, 2200],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses a standalone Match all port while keeping conditional matches uncertain", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const dir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(dir);
      const config = path.join(dir, "config");
      yield* fs.writeFileString(config, "Host box\n HostName box.example\nMatch all\n Port 2222\n");
      yield* fs.writeFileString(path.join(dir, "known_hosts"), "[box]:2223 ssh-ed25519 AAAA\n");
      const hosts = yield* discoverSshHosts({ homeDir });
      assert.deepEqual(
        hosts.map((h) => [h.alias, h.port, h.configuredPort]),
        [
          ["box", null, 2222],
          ["box", 2223, 2222],
        ],
      );
      yield* fs.writeFileString(config, "Host box\nMatch final all\n Port 2222\n");
      assert.strictEqual((yield* discoverSshHosts({ homeDir }))[0]?.configuredPort, null);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("distinguishes redirected and uncertain known_hosts names from literal addresses", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const dir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(dir);
      const config = path.join(dir, "config");
      const office = "Host office\n HostName common\n User dev\n Port 2222\n";
      yield* fs.writeFileString(path.join(dir, "known_hosts"), "[common]:2223 ssh-ed25519 AAAA\n");
      for (const [rule, expected] of [
        ["Host common\n HostName other.example\n User dev\n Port 2222", "other.example"],
        ["Host comm*\n HostName other.example", "other.example"],
        ["Match final all\n HostName other.example", null],
        ["Host common\n Include %h.conf", null],
      ] as const) {
        yield* fs.writeFileString(config, office + rule);
        const hosts = yield* discoverSshHosts({ homeDir });
        const schema = Schema.Array(DesktopDiscoveredSshHostSchema);
        const decoded = yield* Schema.decodeEffect(schema)(
          yield* Schema.encodeEffect(schema)(hosts),
        );
        const known = decoded.find((h) => h.source === "known-hosts");
        assert.deepEqual(
          [known?.alias, known?.hostname, known?.port, known?.configuredHostname],
          ["common", "common", 2223, expected],
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips unreadable directories when expanding Include globs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const sshDir = path.join(homeDir, ".ssh");
      const restrictedDir = path.join(sshDir, "restricted.d");
      const lockedDir = path.join(sshDir, "locked");
      yield* fs.makeDirectory(restrictedDir, { recursive: true });
      yield* fs.makeDirectory(path.join(lockedDir, "sub"), { recursive: true });
      yield* fs.chmod(restrictedDir, 0o000);
      yield* fs.chmod(lockedDir, 0o000);
      yield* Effect.addFinalizer(() => fs.chmod(restrictedDir, 0o700).pipe(Effect.ignore));
      yield* Effect.addFinalizer(() => fs.chmod(lockedDir, 0o700).pipe(Effect.ignore));
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        "Include restricted.d/*.conf\nInclude locked/sub/*.conf\nHost ok\n  HostName ok.example.com\n",
      );
      assert.deepEqual(yield* discoverSshHosts({ homeDir }), [
        {
          alias: "ok",
          hostname: "ok.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("parses known_hosts entries without hashed, revoked or unknown-marker hosts", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseKnownHosts(
          [
            "github.com ssh-ed25519 AAAA",
            "gitlab.com,gitlab-alias ssh-ed25519 BBBB",
            "|1|hashed|entry ssh-ed25519 CCCC",
            "@cert-authority *.example.com ssh-ed25519 DDDD",
            "[ssh.example.com]:2200 ssh-ed25519 EEEE",
            "port.example.com:22 ssh-ed25519 HHHH",
            "::1 ssh-ed25519 FFFF",
            "2001:db8::1 ssh-ed25519 GGGG",
            "@cert-authority ca.example.com ssh-ed25519 IIII",
            "@cert-authority @cert-authority double.example.com ssh-ed25519 JJJJ",
            "@revoked revoked.example.com ssh-ed25519 KKKK",
            "@bogus bogus.example.com ssh-ed25519 MMMM",
            "",
          ].join("\n"),
        ),
        [
          { hostname: "::1", port: null },
          { hostname: "2001:db8::1", port: null },
          { hostname: "ca.example.com", port: null },
          { hostname: "github.com", port: null },
          { hostname: "gitlab-alias", port: null },
          { hostname: "gitlab.com", port: null },
          { hostname: "port.example.com", port: null },
          { hostname: "ssh.example.com", port: 2200 },
        ],
      );
    }),
  );
});
