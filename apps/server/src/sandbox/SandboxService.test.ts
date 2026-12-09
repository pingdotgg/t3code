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

import {
  classifyEnsureLogLine,
  extractPairingUrl,
  extractWorkdirFromUpOutput,
  generateSandboxName,
  inferRepoDirname,
  parseProfileListOutput,
  parseSandboxListOutput,
  parseUntrustedRepoConfig,
  validateSandboxName,
} from "./SandboxCliParser.ts";
import { SandboxService } from "./SandboxService.ts";

const TestLayer = SandboxService.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it("SandboxCliParser parses JSON and table outputs, pairing URLs, names, and untrusted notes", () => {
  assert.equal(validateSandboxName("api-dev-1"), "api-dev-1");
  assert.equal(validateSandboxName("Bad Name"), null);
  assert.equal(validateSandboxName("-leading"), null);

  assert.equal(
    generateSandboxName("https://github.com/acme/my_app.git", "deadbeef"),
    "my-app-dead",
  );
  assert.equal(inferRepoDirname("git@github.com:acme/sbxctl.git"), "sbxctl");
  assert.equal(inferRepoDirname("acme/web"), "web");

  const jsonProfiles = parseProfileListOutput(
    JSON.stringify({
      defaultProfile: "dev",
      untrusted: { file: "/repo/.sbxctl/config.toml", changed: true },
      profiles: [
        {
          name: "dev",
          provider: "Modal shv-internal/dev",
          sandboxCount: 2,
          plugins: ["ssh", "github", "t3"],
          isDefault: true,
          source: "~/.config/sbx/config.toml",
          shared: false,
        },
      ],
    }),
  );
  assert.equal(jsonProfiles.defaultProfile, "dev");
  assert.deepEqual(jsonProfiles.untrustedRepoConfig, {
    file: "/repo/.sbxctl/config.toml",
    changed: true,
  });
  assert.equal(jsonProfiles.profiles[0]?.hasT3Plugin, true);
  assert.equal(jsonProfiles.profiles[0]?.hasSshPlugin, true);

  const upstreamJsonProfiles = parseProfileListOutput(
    JSON.stringify({
      defaultProfile: "dev",
      untrusted: "/repo/.sbxctl/config.toml",
      profiles: [
        {
          name: "dev",
          provider: "Modal shv-internal/dev",
          plugins: ["ssh", "t3-runtime", "cache"],
          defaultRepo: "acme/app",
          sandboxes: 3,
        },
        {
          name: "broken",
          error: "needs Modal credentials",
          sandboxes: 0,
        },
      ],
    }),
  );
  assert.equal(upstreamJsonProfiles.defaultProfile, "dev");
  assert.deepEqual(upstreamJsonProfiles.untrustedRepoConfig, {
    file: "/repo/.sbxctl/config.toml",
    changed: false,
  });
  assert.equal(upstreamJsonProfiles.profiles[0]?.isDefault, true);
  assert.equal(upstreamJsonProfiles.profiles[0]?.sandboxCount, 3);
  assert.equal(upstreamJsonProfiles.profiles[0]?.hasSshPlugin, true);
  assert.equal(upstreamJsonProfiles.profiles[0]?.hasT3Plugin, false);
  assert.equal(upstreamJsonProfiles.profiles[1]?.error, "needs Modal credentials");

  const upstreamJsonSandboxes = parseSandboxListOutput(
    JSON.stringify({
      sandboxes: [
        {
          name: "api-dev",
          profile: "dev",
          status: "awake",
          kind: "dev",
          repo: "acme/app",
          branch: "main",
          workdir: "/work/app",
          owner: "cole",
          createdAt: "2026-12-05T08:00:00.000Z",
          wokeAt: "2026-12-05T09:15:00.000Z",
          sleptAt: null,
        },
      ],
    }),
    upstreamJsonProfiles.profiles,
  );
  assert.equal(upstreamJsonSandboxes.length, 1);
  assert.equal(upstreamJsonSandboxes[0]?.sshHost, "sbx-api-dev");
  assert.equal(upstreamJsonSandboxes[0]?.hasSshPlugin, true);
  assert.equal(upstreamJsonSandboxes[0]?.hasT3Plugin, false);
  assert.match(upstreamJsonSandboxes[0]?.since ?? "", /^\d{2}-\d{2} \d{2}:\d{2}$/);

  const tableProfiles =
    parseProfileListOutput(`PROFILE        PROVIDER                     SANDBOXES   PLUGINS
*dev           Modal shv-internal/dev       1           ssh, github
 team          Modal team/prod              0           t3, ssh

* default profile (in this repo)
  team: from /repo/.sbxctl/config.toml, shared
note: this repo's sandbox config (/repo/.sbxctl/config.toml) is not trusted on this machine; \`sbx trust\` to use it
`);
  assert.equal(tableProfiles.defaultProfile, "dev");
  assert.equal(tableProfiles.profiles.length, 2);
  assert.equal(tableProfiles.profiles[1]?.shared, true);
  assert.equal(tableProfiles.profiles[1]?.hasT3Plugin, true);
  assert.deepEqual(tableProfiles.untrustedRepoConfig, {
    file: "/repo/.sbxctl/config.toml",
    changed: false,
  });

  const tableSandboxes = parseSandboxListOutput(
    `NAME               PROFILE      STATUS   SINCE        BY         REPO
api-dev            dev          awake    12-04 13:18  alice      acme/app
feat-ui            team         asleep   -            -          acme/app  (preview of feat/ui)
`,
    tableProfiles.profiles,
  );
  assert.equal(tableSandboxes.length, 2);
  assert.equal(tableSandboxes[0]?.sshHost, "sbx-api-dev");
  assert.equal(tableSandboxes[1]?.status, "asleep");
  assert.equal(tableSandboxes[1]?.kind, "preview");
  assert.equal(tableSandboxes[1]?.branch, "feat/ui");

  assert.deepEqual(extractPairingUrl("Pairing URL: http://127.0.0.1:37730/pair#token=secret123"), {
    pairingUrl: "http://127.0.0.1:37730/pair#token=secret123",
    httpBaseUrl: "http://127.0.0.1:37730/",
  });
  assert.deepEqual(
    extractPairingUrl("t3code://pair?pairingUrl=https%3A%2F%2Fbox.ts.net%2Fpair%23token%3Dabc"),
    {
      pairingUrl: "https://box.ts.net/pair#token=abc",
      httpBaseUrl: "https://box.ts.net/",
    },
  );
  assert.equal(
    extractWorkdirFromUpOutput("my-box: sbx-my-box  (acme/app → /work/app)"),
    "/work/app",
  );
  assert.deepEqual(
    parseUntrustedRepoConfig(
      "this repo has a sandbox config, /tmp/repo/.sbxctl/config.toml, that changed since you trusted it",
    ),
    { file: "/tmp/repo/.sbxctl/config.toml", changed: true },
  );
  assert.equal(classifyEnsureLogLine("waking api-dev...", "existing")?.stage, "waking");
  assert.equal(classifyEnsureLogLine("running setup script", "new")?.stage, "booting");
});

it.layer(Layer.mergeAll(NodeServices.layer, TestLayer))("SandboxService CLI integration", (it) => {
  it.effect("returns available: false when SBX_BIN and PATH have no sbx binary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempHome = yield* fs.makeTempDirectoryScoped();
      const service = yield* SandboxService;
      const result = yield* service
        .status({})
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempHome),
          Effect.provideService(HostProcess.Environment, { PATH: "" }),
        );
      assert.equal(result.available, false);
      assert.equal(result.profiles.length, 0);
      assert.equal(result.sandboxes.length, 0);
    }),
  );

  it.effect("queries status, streams ensure with pairing URL, sleeps, and removes sandboxes", () =>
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
  printf '{"defaultProfile":"dev","repoConfig":null,"untrusted":null,"profiles":[{"name":"dev","provider":"Modal dev","sandboxCount":1,"plugins":["ssh","t3"],"isDefault":true,"source":"~/.config/sbx/config.toml","shared":false}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '[{"name":"demo-1234","profile":"dev","status":"awake","since":"12-04 13:00","owner":"cole","repo":"acme/app","branch":"main","kind":"dev"}]\n'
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
  echo "slept $2"
  exit 0
fi
if [ "$1" = "rm" ]; then
  echo "removed $2"
  exit 0
fi
exit 1
`,
      );
      yield* fs.chmod(fakeSbx, 0o755);

      const service = yield* SandboxService;
      const env = { PATH: tempDir, SBX_BIN: fakeSbx };

      const statusResult = yield* service
        .status({ projectCwd: tempDir })
        .pipe(Effect.provideService(HostProcess.Environment, env));
      assert.equal(statusResult.available, true);
      assert.equal(statusResult.defaultProfile, "dev");
      assert.equal(statusResult.profiles[0]?.hasT3Plugin, true);
      assert.equal(statusResult.sandboxes[0]?.name, "demo-1234");

      const events = yield* service
        .ensure({
          mode: "new",
          name: "demo-1234",
          profile: "dev",
          repo: "acme/app",
          projectCwd: tempDir,
        })
        .pipe(Stream.runCollect, Effect.provideService(HostProcess.Environment, env));

      const ready = events.find((event) => event.stage === "ready");
      assert.isDefined(ready);
      assert.deepEqual(ready?.connection, {
        kind: "pairing",
        pairingUrl: "http://127.0.0.1:37730/pair#token=tok123",
        httpBaseUrl: "http://127.0.0.1:37730/",
        sandboxWorkdir: "/work/app",
        sshHost: "sbx-demo-1234",
      });

      const slept = yield* service
        .sleep({ name: "demo-1234", profile: "dev" })
        .pipe(Effect.provideService(HostProcess.Environment, env));
      assert.equal(slept.ok, true);

      const removed = yield* service
        .remove({ name: "demo-1234", profile: "dev", force: true })
        .pipe(Effect.provideService(HostProcess.Environment, env));
      assert.equal(removed.ok, true);

      const logged = yield* fs.readFileString(argsLog);
      assert.include(logged, "-p dev up demo-1234");
      assert.include(logged, "--tag created-by=t3");
      assert.include(logged, "-p dev sleep demo-1234");
      assert.include(logged, "-p dev rm demo-1234 --force");
    }),
  );

  it.effect(
    "passes --pair for t3 profiles and defaults workdir to /work/work for new no-repo sandboxes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const argsLog = path.join(tempDir, "args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
echo "$*" >> "${argsLog}"
if [ "$1" = "profile" ] && [ "$2" = "ls" ]; then
  printf '{"defaultProfile":"dev","repoConfig":null,"untrusted":null,"profiles":[{"name":"dev","provider":"Modal dev","sandboxCount":0,"plugins":["ssh","t3"],"isDefault":true,"source":"~/.config/sbx/config.toml","shared":false}]}\n'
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
  echo "Pairing URL: http://127.0.0.1:37730/pair#token=tok-pair"
  exit 0
fi
exit 1
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const service = yield* SandboxService;
        const events = yield* service
          .ensure({
            mode: "new",
            name: "norepo-1234",
            profile: "dev",
            projectCwd: tempDir,
          })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, { PATH: tempDir, SBX_BIN: fakeSbx }),
          );

        const ready = events.find((event) => event.stage === "ready");
        assert.equal(ready?.connection?.sandboxWorkdir, "/work/work");
        const logged = yield* fs.readFileString(argsLog);
        assert.isTrue(logged.includes("--pair"));
        assert.isFalse(logged.includes("run norepo-1234"));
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
      const argsLog = path.join(tempDir, "args.log");
      const fakeSbx = path.join(tempDir, "sbx");
      yield* fs.writeFileString(
        fakeSbx,
        `#!/bin/sh
echo "$*" >> "${argsLog}"
if [ "$1" = "profile" ] && [ "$2" = "ls" ]; then
  printf '{"defaultProfile":"dev","repoConfig":null,"untrusted":null,"profiles":[{"name":"dev","provider":"Modal dev","sandboxCount":1,"plugins":["ssh"],"isDefault":true,"source":"~/.config/sbx/config.toml","shared":false}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '[{"name":"awake-box","profile":"dev","status":"awake","since":"12-04 13:00","owner":"cole","repo":"acme/app","branch":"main","kind":"dev"}]\n'
  exit 0
fi
echo "unexpected command: $*" >&2
exit 1
`,
      );
      yield* fs.chmod(fakeSbx, 0o755);

      const service = yield* SandboxService;
      const events = yield* service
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

  it.effect(
    "uses upstream sbx up --json flags, accepts object ls --json output, and connects s3 profiles via relay",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const projectDir = path.join(tempDir, "repo");
        const stateDir = path.join(tempDir, "sbx-state");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        const argsLog = path.join(tempDir, "args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
for arg in "$@"; do
  printf '<%s>\n' "$arg" >> "${argsLog}"
done
printf '%s\n' '---' >> "${argsLog}"
if [ "$1" = "profile" ] && [ "$2" = "ls" ]; then
  printf '{"defaultProfile":"dev","profiles":[{"name":"dev","provider":"Modal dev","plugins":["s3"],"state":"DynamoDB","sandboxes":1}]}\n'
  exit 0
fi
if [ "$1" = "ls" ]; then
  printf '{"sandboxes":[{"name":"existing-box","profile":"dev","status":"awake","kind":"dev","repo":"acme/repo","branch":"main","workdir":"/work/repo","owner":"cole","provider":"nitro","s3EnvironmentId":"env-existing","tags":{"team":"core"}}]}\n'
  exit 0
fi
if [ "$1" = "-p" ]; then
  echo "sbx: creating from-s3" >&2
  printf '{"sandbox":{"name":"from-s3","workdir":"/work/repo","s3EnvironmentId":"env-new-1"}}\n'
  exit 0
fi
echo "unexpected: $*" >&2
exit 1
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const env = { PATH: tempDir, SBX_BIN: fakeSbx, SBX_STATE_DIR: stateDir };
        const currentStatus = yield* sandbox
          .status({ projectCwd: projectDir })
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, env),
          );
        assert.equal(currentStatus.sandboxes.length, 1);
        assert.equal(currentStatus.sandboxes[0]?.provider, "nitro");
        assert.equal(currentStatus.sandboxes[0]?.s3EnvironmentId, "env-existing");
        assert.equal(currentStatus.sandboxes[0]?.hasS3Plugin, true);
        assert.deepEqual(currentStatus.sandboxes[0]?.tags, { team: "core" });

        const events = yield* sandbox
          .ensure({
            mode: "new",
            name: "from-s3",
            profile: "dev",
            provider: "nitro",
            repo: "acme/repo",
            branch: "main",
            projectCwd: projectDir,
          })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, env),
          );

        const ready = events.find((event) => event.stage === "ready");
        assert.deepEqual(ready?.connection, {
          kind: "relay",
          environmentId: "env-new-1",
          sandboxWorkdir: "/work/repo",
        });

        const logged = yield* fs.readFileString(argsLog);
        assert.include(logged, "<--provider>\n<nitro>");
        assert.include(logged, "<--tag>\n<created-by=t3>");
        assert.include(logged, "<--no-open>\n<--json>");
        assert.isFalse(logged.includes("<--base-image>"));
        assert.isFalse(logged.includes("<--prebuilt-image>"));
        assert.isFalse(logged.includes("<--image-cmd>"));
      }),
  );

  it.effect(
    "streams buildBaseImage progress and parses upstream image build/bake JSON output",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const projectDir = path.join(tempDir, "repo");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        const argsLog = path.join(tempDir, "build-args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
for arg in "$@"; do
  printf '<%s>\n' "$arg" >> "${argsLog}"
done
printf '%s\n' '---' >> "${argsLog}"
echo "sbx: building image layer" >&2
if echo "$*" | grep -q "bake"; then
  printf '{"image":"modal:im-baked-99","provider":"modal","base":"debian:bookworm-slim","layers":["base"],"repo":"acme/repo","branch":"main","seconds":12}\n'
else
  printf '{"image":"modal:im-built-42","provider":"modal","base":"debian:bookworm-slim","layers":["base"],"seconds":8}\n'
fi
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const buildEvents = yield* sandbox
          .buildBaseImage({
            mode: "build",
            profile: "dev",
            projectCwd: projectDir,
          })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, {
              PATH: tempDir,
              SBX_BIN: fakeSbx,
            }),
          );

        const readyBuild = buildEvents.find((event) => event.stage === "ready");
        assert.equal(readyBuild?.imageId, "modal:im-built-42");
        assert.equal(readyBuild?.prebuilt, true);
        assert.isTrue(buildEvents.some((event) => event.logLine === "sbx: building image layer"));

        const bakeEvents = yield* sandbox
          .buildBaseImage({
            mode: "bake",
            profile: "dev",
            repo: "acme/repo",
            branch: "main",
            projectCwd: projectDir,
          })
          .pipe(
            Stream.runCollect,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, {
              PATH: tempDir,
              SBX_BIN: fakeSbx,
            }),
          );

        const readyBake = bakeEvents.find((event) => event.stage === "ready");
        assert.equal(readyBake?.imageId, "modal:im-baked-99");
        const logged = yield* fs.readFileString(argsLog);
        assert.include(logged, "<-p>\n<dev>\n<image>\n<build>\n<--json>");
        assert.include(
          logged,
          "<-p>\n<dev>\n<image>\n<bake>\n<--repo>\n<acme/repo>\n<--branch>\n<main>\n<--json>",
        );
        assert.isFalse(logged.includes("<--setup-cmd>"));
        assert.isFalse(logged.includes("<--base-image>"));
      }),
  );

  it.effect(
    "setDefaultProfile invokes sbx profile default, validates profile names, and rejects control planes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const projectDir = path.join(tempDir, "repo");
        yield* fs.makeDirectory(projectDir, { recursive: true });
        const argsLog = path.join(tempDir, "default-args.log");
        const fakeSbx = path.join(tempDir, "sbx");
        yield* fs.writeFileString(
          fakeSbx,
          `#!/bin/sh
for arg in "$@"; do
  printf '<%s>\n' "$arg" >> "${argsLog}"
done
if [ "$3" = "missing" ]; then
  printf '%s\n' 'sbx: no profile called missing (see \`sbx profile ls\`)' >&2
  exit 1
fi
echo "sbx: default profile is now $3" >&2
printf '{"defaultProfile":"%s","changed":true}\n' "$3"
`,
        );
        yield* fs.chmod(fakeSbx, 0o755);

        const sandbox = yield* SandboxService;
        const env = { PATH: tempDir, SBX_BIN: fakeSbx };

        const ok = yield* sandbox
          .setDefaultProfile({ profile: "work", projectCwd: projectDir })
          .pipe(
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, env),
          );
        assert.equal(ok.ok, true);
        assert.equal(ok.message, "default profile is now work");

        const logged = yield* fs.readFileString(argsLog);
        assert.include(logged, "<profile>\n<default>\n<work>\n<--json>");

        const invalidName = yield* sandbox
          .setDefaultProfile({ profile: "Bad Name" })
          .pipe(
            Effect.flip,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, env),
          );
        assert.include(invalidName.message, "Invalid profile name");

        const controlPlaneRejected = yield* sandbox
          .setDefaultProfile({
            profile: "work",
            controlPlane: { url: "https://sbx.example.com" },
          })
          .pipe(
            Effect.flip,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, env),
          );
        assert.include(controlPlaneRejected.message, "control plane");

        const cliFailed = yield* sandbox
          .setDefaultProfile({ profile: "missing", projectCwd: projectDir })
          .pipe(
            Effect.flip,
            Effect.provideService(HostProcess.HomeDirectory, tempDir),
            Effect.provideService(HostProcess.Environment, env),
          );
        assert.equal(cliFailed.message, "no profile called missing (see `sbx profile ls`)");
      }),
  );
});
