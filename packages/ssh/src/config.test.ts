import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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

  it.effect("ignores unreachable Host aliases from conditional Include files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const sshDir = path.join(homeDir, ".ssh");
      yield* fs.makeDirectory(sshDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(sshDir, "config"),
        [
          "Host loop",
          "  Include config",
          "Host devbox app-* !app-test",
          "  Include extra.conf",
          "Host prod-*",
          "  Include extra.conf",
          ...Array.from({ length: 16 }, (_, n) => `Host dev${n}-*\n  Include shared.conf`),
          "Host *",
          "  Include shared.conf",
          "",
        ].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(sshDir, "shared.conf"),
        "Host prod-db\n  HostName db.example.com\n",
      );
      yield* fs.writeFileString(
        path.join(sshDir, "extra.conf"),
        [
          "Host staging app-test",
          "  HostName unreachable.example.com",
          "Host devbox app-1 prod-1",
          "  HostName %h.example.com",
          "",
        ].join("\n"),
      );
      assert.deepEqual(yield* discoverSshHosts({ homeDir }), [
        {
          alias: "app-1",
          hostname: "app-1.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "loop",
          hostname: "loop",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "prod-1",
          hostname: "prod-1.example.com",
          username: null,
          port: null,
          source: "ssh-config",
        },
        {
          alias: "prod-db",
          hostname: "prod-db",
          username: null,
          port: null,
          source: "ssh-config",
        },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every alias when a large Include glob is reached under two Host blocks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* makeTempHomeDir();
      const includeDir = path.join(homeDir, ".ssh", "config.d");
      yield* fs.makeDirectory(includeDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(homeDir, ".ssh", "config"),
        "Host dev-*\n  Include config.d/*\nHost prod-*\n  Include config.d/*\n",
      );
      for (let n = 1; n <= 257; n += 1) {
        yield* fs.writeFileString(
          path.join(includeDir, String(n).padStart(3, "0")),
          `Host prod-${n}\n  HostName %h.example.com\n`,
        );
      }
      const hosts = yield* discoverSshHosts({ homeDir });
      assert.equal(hosts.length, 257);
      assert.equal(
        hosts.find((host) => host.alias === "prod-257")?.hostname,
        "prod-257.example.com",
      );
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
