import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { NO_CONTROL_PLANE_MESSAGE, SandboxService } from "./SandboxService.ts";

const TestLayer = SandboxService.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.layer(Layer.mergeAll(NodeServices.layer, TestLayer))(
  "SandboxService local CLI and control-plane fallback",
  (it) => {
    it.effect(
      "fails control-plane-only operations without a control plane and reports missing local sbx",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempHome = yield* fs.makeTempDirectoryScoped();
          const sandbox = yield* SandboxService;
          const env = { PATH: "" };

          const status = yield* sandbox
            .status({})
            .pipe(
              Effect.provideService(HostProcess.HomeDirectory, tempHome),
              Effect.provideService(HostProcess.Environment, env),
            );
          assert.equal(status.available, false);
          assert.equal(status.error, null);
          assert.deepEqual(status.sandboxes, []);

          const missingCliFailures = [
            yield* sandbox
              .ensure({ mode: "new" })
              .pipe(
                Stream.runCollect,
                Effect.flip,
                Effect.provideService(HostProcess.HomeDirectory, tempHome),
                Effect.provideService(HostProcess.Environment, env),
              ),
            yield* sandbox
              .sleep({ name: "api-dev" })
              .pipe(
                Effect.flip,
                Effect.provideService(HostProcess.HomeDirectory, tempHome),
                Effect.provideService(HostProcess.Environment, env),
              ),
            yield* sandbox
              .remove({ name: "api-dev" })
              .pipe(
                Effect.flip,
                Effect.provideService(HostProcess.HomeDirectory, tempHome),
                Effect.provideService(HostProcess.Environment, env),
              ),
          ];
          for (const failure of missingCliFailures) {
            assert.include(failure.message, "sbxctl CLI (sbx) was not found");
          }

          const controlPlaneOnlyFailures = [
            yield* sandbox.profileSettings({ profile: "dev" }).pipe(Effect.flip),
            yield* sandbox
              .setProfileSetting({ profile: "dev", setting: "s3.account", value: "a@b.c" })
              .pipe(Effect.flip),
            yield* sandbox.createProfile({ name: "dev" }).pipe(Effect.flip),
            yield* sandbox.removeProfile({ name: "dev" }).pipe(Effect.flip),
            yield* sandbox.team({}).pipe(Effect.flip),
            yield* sandbox.addTeamMember({ email: "a@b.c" }).pipe(Effect.flip),
            yield* sandbox.removeTeamMember({ email: "a@b.c" }).pipe(Effect.flip),
          ];
          for (const failure of controlPlaneOnlyFailures) {
            assert.equal(failure.message, NO_CONTROL_PLANE_MESSAGE);
          }
        }),
    );

    it.effect("lists local status, pairs with t3 profiles, sleeps, and removes sandboxes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const argsLog = path.join(tempDir, "lifecycle-args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
echo "$*" >> "${argsLog}"
if [ "$1" = "profile" ] && [ "$2" = "ls" ] && [ "$3" = "--json" ]; then
  printf '{"defaultProfile":"dev","profiles":[{"name":"dev","provider":"Modal dev","sandboxCount":1,"plugins":["ssh","t3"],"isDefault":true,"source":"~/.config/sbx/config.toml","shared":false}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '{"sandboxes":[{"name":"demo-1234","profile":"dev","status":"awake","since":"12-04 13:00","owner":"cole","repo":"acme/app","branch":"main","kind":"dev"}]}\n'
  exit 0
fi
if [ "$1" = "-p" ]; then
  shift 2
fi
if [ "$1" = "up" ]; then
  echo "creating sandbox $2..."
  echo "booting container & running setup..."
  echo "$2: sbx-$2  (acme/app → /work/app)"
  echo "Pairing URL: http://127.0.0.1:37730/pair#token=tok123"
  exit 0
fi
if [ "$1" = "sleep" ]; then
  echo "sbx: slept $2" >&2
  exit 0
fi
if [ "$1" = "rm" ]; then
  echo "sbx: removed $2" >&2
  exit 0
fi
exit 1
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const env = { PATH: tempDir, SBX_BIN: fakeSbx };

        const statusResult = yield* sandbox
          .status({ projectCwd: tempDir })
          .pipe(
            Effect.provideService(HostProcess.Environment, env),
            Effect.provideService(HostProcess.Username, "cole"),
          );
        assert.equal(statusResult.available, true);
        assert.equal(statusResult.sbxPath, fakeSbx);
        assert.equal(statusResult.defaultProfile, "dev");
        assert.equal(statusResult.currentOwner, "cole");
        assert.equal(statusResult.profiles[0]?.hasT3Plugin, true);
        assert.equal(statusResult.sandboxes[0]?.name, "demo-1234");

        const overriddenOwnerStatus = yield* sandbox
          .status({ projectCwd: tempDir })
          .pipe(
            Effect.provideService(HostProcess.Environment, { ...env, SBX_OWNER: "custom-owner" }),
            Effect.provideService(HostProcess.Username, "cole"),
          );
        assert.equal(overriddenOwnerStatus.currentOwner, "custom-owner");

        yield* sandbox
          .status({ projectCwd: tempDir, refresh: true })
          .pipe(Effect.provideService(HostProcess.Environment, env));

        const events = yield* sandbox
          .ensure({
            mode: "new",
            name: "demo-1234",
            profile: "dev",
            repo: "acme/app",
            projectCwd: tempDir,
          })
          .pipe(Stream.runCollect, Effect.provideService(HostProcess.Environment, env));

        const ready = events.find((event) => event.stage === "ready");
        assert.deepEqual(ready?.connection, {
          kind: "pairing",
          pairingUrl: "http://127.0.0.1:37730/pair#token=tok123",
          httpBaseUrl: "http://127.0.0.1:37730/",
          sandboxWorkdir: "/work/app",
          sshHost: "sbx-demo-1234",
        });

        const slept = yield* sandbox
          .sleep({ name: "demo-1234", profile: "dev" })
          .pipe(Effect.provideService(HostProcess.Environment, env));
        assert.deepEqual(slept, { ok: true, message: "slept demo-1234" });

        const removed = yield* sandbox
          .remove({ name: "demo-1234", profile: "dev", force: true })
          .pipe(Effect.provideService(HostProcess.Environment, env));
        assert.deepEqual(removed, { ok: true, message: "removed demo-1234" });

        const logged = yield* fs.readFileString(argsLog);
        assert.include(logged, "ls --local --json");
        assert.include(logged, "ls --json");
        assert.include(logged, "-p dev up demo-1234");
        assert.include(logged, "--pair --no-open --json");
        assert.include(logged, "--tag created-by=t3");
        assert.include(logged, "-p dev sleep demo-1234 --json");
        assert.include(logged, "-p dev rm demo-1234 --force --json");
      }),
    );

    it.effect("falls back to `sbx pair` when `up --pair` omits a pairing URL", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const argsLog = path.join(tempDir, "pair-args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
echo "$*" >> "${argsLog}"
if [ "$1" = "profile" ] && [ "$2" = "ls" ]; then
  printf '{"defaultProfile":"dev","profiles":[{"name":"dev","provider":"Modal dev","sandboxCount":0,"plugins":["t3"],"isDefault":true}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '[]\n'
  exit 0
fi
if [ "$1" = "-p" ]; then
  shift 2
fi
if [ "$1" = "up" ]; then
  printf '{"sandbox":{"workdir":"/work/work"}}\n'
  exit 0
fi
if [ "$1" = "pair" ]; then
  echo "Pairing URL: https://box.ts.net/pair#token=pair-fallback"
  exit 0
fi
exit 1
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const events = yield* sandbox
          .ensure({ mode: "new", name: "pair-box", profile: "dev", projectCwd: tempDir })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, { PATH: tempDir, SBX_BIN: fakeSbx }),
          );

        const ready = events.find((event) => event.stage === "ready");
        assert.deepEqual(ready?.connection, {
          kind: "pairing",
          pairingUrl: "https://box.ts.net/pair#token=pair-fallback",
          httpBaseUrl: "https://box.ts.net/",
          sandboxWorkdir: "/work/work",
          sshHost: null,
        });
        const logged = yield* fs.readFileString(argsLog);
        assert.include(logged, "-p dev pair pair-box --no-open");
      }),
    );

    it.effect("connects local [s3] profiles via relay without --pair and passes --provider", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const projectDir = path.join(tempDir, "repo");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        const argsLog = path.join(tempDir, "s3-args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
for arg in "$@"; do
  printf '<%s>\n' "$arg" >> "${argsLog}"
done
if [ "$1" = "profile" ] && [ "$2" = "ls" ]; then
  printf '{"defaultProfile":"dev","profiles":[{"name":"dev","provider":"Modal dev","plugins":["s3","t3"],"sandboxes":0}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '{"sandboxes":[]}\n'
  exit 0
fi
if [ "$1" = "-p" ]; then
  echo "sbx: creating from-s3" >&2
  printf '{"sandbox":{"name":"from-s3","workdir":"/work/repo","s3EnvironmentId":"env-local-1"}}\n'
  exit 0
fi
exit 1
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const events = yield* sandbox
          .ensure({
            mode: "new",
            name: "from-s3",
            profile: "dev",
            provider: "nitro",
            waitSetup: true,
            skipStart: true,
            repo: "acme/repo",
            branch: "main",
            projectCwd: projectDir,
          })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, { PATH: tempDir, SBX_BIN: fakeSbx }),
          );

        const ready = events.find((event) => event.stage === "ready");
        assert.deepEqual(ready?.connection, {
          kind: "relay",
          environmentId: "env-local-1",
          sandboxWorkdir: "/work/repo",
        });
        const logged = yield* fs.readFileString(argsLog);
        assert.include(logged, "<--provider>\n<nitro>");
        assert.include(logged, "<--wait-setup>\n<--no-start>");
        assert.isFalse(logged.includes("<--pair>"));
      }),
    );

    it.effect("skips sbx up for awake SSH-only sandboxes with an existing hosts.json entry", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const stateDir = path.join(tempDir, "sbx-state");
        yield* fs.makeDirectory(path.join(stateDir, "ssh"), { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "ssh", "hosts.json"),
          JSON.stringify({ "sbx-awake-box": { user: "cole", proxy: "sbx ssh-proxy awake-box" } }),
        );
        const argsLog = path.join(tempDir, "ssh-args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
echo "$*" >> "${argsLog}"
if [ "$1" = "profile" ] && [ "$2" = "ls" ]; then
  printf '{"defaultProfile":"dev","profiles":[{"name":"dev","provider":"Modal dev","sandboxCount":1,"plugins":["ssh"],"isDefault":true}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '[{"name":"awake-box","profile":"dev","status":"awake","since":"12-04 13:00","owner":"cole","repo":"acme/app","branch":"main","kind":"dev"}]\n'
  exit 0
fi
exit 1
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const events = yield* sandbox
          .ensure({
            mode: "existing",
            name: "awake-box",
            profile: "dev",
            projectCwd: tempDir,
            preferServerSshBridge: false,
          })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, {
              PATH: tempDir,
              SBX_BIN: fakeSbx,
              SBX_STATE_DIR: stateDir,
            }),
          );

        const ready = events.find((event) => event.stage === "ready");
        assert.deepEqual(ready?.connection, {
          kind: "ssh",
          sshHost: "sbx-awake-box",
          sandboxWorkdir: "/work/app",
        });
        const logged = yield* fs.readFileString(argsLog);
        assert.isFalse(logged.includes("up awake-box"));
      }),
    );
  },
);
