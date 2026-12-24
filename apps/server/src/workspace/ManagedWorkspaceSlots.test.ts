import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runForkMigrations } from "../persistence/ForkMigrations.ts";
import * as ManagedWorkspaceSlots from "./ManagedWorkspaceSlots.ts";

const fixtureLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

it.live(
  "releases only the deleted owner's slot generation, including after the path is reused",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      yield* runForkMigrations();
      yield* sql`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT NOT NULL
      )
    `;
      const fixture = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-managed-slots-" }),
      );
      const projectRoot = path.join(fixture, "project");
      const poolRoot = path.join(fixture, "pool");
      const checkout = path.join(poolRoot, "slots", "slot-01");
      const marker = path.join(checkout, "reservation-branch");
      const binary = path.join(fixture, "local-slot-cli");
      const poolConfig = path.join(fixture, "pool.json");
      const operator = path.join(fixture, "operator.json");
      yield* fs.makeDirectory(projectRoot);
      yield* fs.makeDirectory(checkout, { recursive: true });
      yield* fs.writeFileString(poolConfig, JSON.stringify({ root: poolRoot, slot_count: 1 }));
      yield* fs.writeFileString(
        operator,
        JSON.stringify({
          projects: [{ projectRoot, poolConfig, binary, repository: "repo" }],
        }),
      );
      yield* fs.writeFileString(
        binary,
        `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const arg = (key) => args[args.indexOf(key) + 1];
const file = ${JSON.stringify(marker)};
const slot = ${JSON.stringify(checkout)};
if (args[2] === "acquire") {
  fs.writeFileSync(file, arg("--branch"));
  process.stdout.write(JSON.stringify({
    id: arg("--reservation-id"), path: slot, commit: arg("--revision"), branch: arg("--branch"),
  }));
} else if (args[2] === "release") {
  fs.rmSync(file);
} else {
  process.exitCode = 2;
}
`,
      );
      yield* fs.chmod(binary, 0o700);

      const slotsLayer = ManagedWorkspaceSlots.layer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              T3CODE_MANAGED_WORKSPACE_CONFIG: operator,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots;
        const managedProject = yield* service.findProject(projectRoot);
        assert.isNotNull(managedProject);
        assert.isNull(yield* service.findProject(fixture));
        const first = ThreadId.make("first-owner");
        const second = ThreadId.make("second-owner");
        const firstClaim = {
          ...managedProject!,
          threadId: first,
          preparationId: CommandId.make("first-preparation"),
          commit: "ab".repeat(20),
          branch: "first",
        };
        assert.deepEqual(yield* service.acquire(firstClaim), { path: checkout, refName: "first" });
        const binding = JSON.stringify({ worktreePath: checkout });
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (thread_id, payload_json)
        VALUES (${first}, ${binding})
      `;
        assert.isTrue(yield* service.containsRegistered(checkout));
        assert.isFalse(yield* service.isGuestWorkspacePath(checkout, "subtree"));
        assert.isFalse(yield* service.containsRegistered(path.join(poolRoot, "slots")));
        const removal = { cwd: projectRoot, path: checkout, force: true };
        const byPath = yield* service.removeForDeletedThread(removal).pipe(Effect.flip);
        assert.equal(byPath.stage, "owner");
        const stillLive = yield* service
          .removeForDeletedThread({ ...removal, threadId: first })
          .pipe(Effect.flip);
        assert.equal(stillLive.stage, "owner");

        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = ${first}`;
        const sharedBinding = JSON.stringify({ worktreePath: path.join(checkout, "shared") });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (thread_id, payload_json)
          VALUES ('shared-thread', ${sharedBinding})
        `;
        const shared = yield* service
          .removeForDeletedThread({ ...removal, threadId: first })
          .pipe(Effect.flip);
        assert.equal(shared.stage, "in-use");
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'shared-thread'`;
        assert.isTrue(yield* service.removeForDeletedThread({ ...removal, threadId: first }));
        assert.isFalse(yield* fs.exists(marker));
        assert.isFalse(yield* service.containsRegistered(checkout));
        assert.isNull(yield* service.acquire(firstClaim));

        const secondClaim = {
          ...firstClaim,
          threadId: second,
          preparationId: CommandId.make("second-preparation"),
          branch: "second",
        };
        assert.deepEqual(yield* service.acquire(secondClaim), {
          path: checkout,
          refName: "second",
        });
        assert.isTrue(yield* service.removeForDeletedThread({ ...removal, threadId: first }));
        assert.equal(yield* fs.readFileString(marker), "second");

        const staleRollback = yield* service
          .rollback({
            threadId: second,
            preparationId: firstClaim.preparationId,
            path: checkout,
          })
          .pipe(Effect.flip);
        assert.equal(staleRollback.stage, "custody");
        yield* service.rollback({
          threadId: second,
          preparationId: secondClaim.preparationId,
          path: checkout,
        });
        assert.isFalse(yield* fs.exists(marker));
      }).pipe(Effect.provide(slotsLayer));
    }).pipe(Effect.provide(fixtureLayer)),
);

it.live.each(["reconnect", "rollback before grant"] as const)(
  "keeps custody across a lost grant during %s",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* runForkMigrations();
      const fixture = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-managed-guest-" }),
      );
      const projectRoot = path.join(fixture, "project");
      const projectAlias = path.join(fixture, "project-alias");
      const poolRoot = path.join(fixture, "pool");
      const checkout = path.join(poolRoot, "slots", "slot-01");
      const nested = path.join(checkout, "nested");
      const held = path.join(fixture, "slot-held");
      const stopped = path.join(fixture, "guest-stopped");
      const slotReleaseAttempt = path.join(fixture, "slot-release-attempt");
      const attempts = path.join(fixture, "guest-attempts");
      const prior = path.join(fixture, "prior-reservation");
      const binary = path.join(fixture, "slot-cli");
      const guestBinary = path.join(fixture, "sandbox-cli");
      const poolConfig = path.join(fixture, "pool.json");
      const operator = path.join(fixture, "operator.json");
      const leaseId = "01".padEnd(26, "1");
      const providerInstanceId = ProviderInstanceId.make("operator-acp");
      const guest = {
        binary: guestBinary,
        profile: "test-darwin",
        image: `images.example/guest@sha256:${"ab".repeat(32)}`,
        providerInstanceId,
        command: "/usr/local/bin/image-acp",
        gitCommand: "/usr/libexec/git",
        args: ["--acp"],
        modelRelay: true,
        gitRelay: { fetch: true, push: false },
      };
      yield* fs.makeDirectory(projectRoot);
      yield* fs.symlink(projectRoot, projectAlias);
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.writeFileString(poolConfig, JSON.stringify({ root: poolRoot, slot_count: 1 }));
      yield* fs.writeFileString(
        operator,
        JSON.stringify({
          projects: [{ projectRoot: projectAlias, poolConfig, binary, repository: "repo", guest }],
        }),
      );
      yield* fs.writeFileString(
        binary,
        `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const arg = (flag) => argv[argv.indexOf(flag) + 1];
const held = ${JSON.stringify(held)};
if (argv[2] === "acquire") {
  fs.writeFileSync(held, "owned");
  process.stdout.write(JSON.stringify({
    id: arg("--reservation-id"), path: ${JSON.stringify(checkout)},
    commit: arg("--revision"), branch: arg("--branch"),
  }));
} else if (argv[2] === "release" && fs.existsSync(${JSON.stringify(stopped)})) {
  const attempt = ${JSON.stringify(slotReleaseAttempt)};
  if (fs.existsSync(attempt)) fs.rmSync(held);
  else {
    fs.writeFileSync(attempt, "");
    process.exitCode = 3;
  }
} else {
  process.exitCode = 3;
}
`,
      );
      yield* fs.writeFileString(
        guestBinary,
        `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const argv = process.argv.slice(2);
const arg = (flag) => argv[argv.indexOf(flag) + 1];
const events = ${JSON.stringify(attempts)};
const prior = ${JSON.stringify(prior)};
const leaseId = ${JSON.stringify(leaseId)};
assert.deepEqual(argv.slice(0, 2), ["--profile", "test-darwin"]);
if (argv[2] === "create") {
  const file = arg("--workspace-reservation");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const reservation = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(reservation.path, ${JSON.stringify(checkout)});
  assert.equal(arg("--image"), ${JSON.stringify(guest.image)});
  assert.ok(argv.includes("--darwin-model-relay"));
  assert.ok(argv.includes("--darwin-git-fetch-relay"));
  assert.ok(!argv.includes("--darwin-git-push-relay"));
  fs.appendFileSync(events, "create\\n");
  if (!fs.existsSync(prior)) {
    fs.writeFileSync(prior, reservation.id, { mode: 0o600 });
    process.exitCode = 3;
  } else {
    assert.equal(fs.readFileSync(prior, "utf8"), reservation.id);
    process.stdout.write(JSON.stringify({
      lease_id: leaseId, provider: "darwin_vm", deadline: { secs_since_epoch: 4000000000 },
    }));
  }
} else if (argv[2] === "remove") {
  const withoutLease = ${JSON.stringify(scenario === "rollback before grant")};
  assert.equal(argv[3], withoutLease ? "--workspace-reservation" : leaseId);
  const file = arg("--workspace-reservation");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const reservation = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(fs.readFileSync(prior, "utf8") === reservation.id, true);
  const retried = fs.readFileSync(events, "utf8").includes("remove");
  fs.appendFileSync(events, "remove\\n");
  assert.ok(argv.includes("--json"));
  if (!retried) {
    process.stdout.write(JSON.stringify({ lease_id: withoutLease ? undefined : "02".padEnd(26, "2"), outcome: "deleted" }));
  }
  else {
    fs.writeFileSync(${JSON.stringify(stopped)}, "");
    process.stdout.write(JSON.stringify({ lease_id: leaseId, outcome: "deleted" }));
  }
} else process.exitCode = 3;
`,
      );
      yield* fs.chmod(binary, 0o700);
      yield* fs.chmod(guestBinary, 0o700);
      const alias = path.join(fixture, "alias");
      const outside = path.join(checkout, "outside");
      const indirect = path.join(fixture, "indirect");
      yield* fs.symlink(checkout, alias);
      yield* fs.symlink(projectRoot, outside);
      yield* fs.symlink(outside, indirect);
      const slotsLayer = ManagedWorkspaceSlots.layer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              T3CODE_MANAGED_WORKSPACE_CONFIG: operator,
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots;
        const configured = yield* service.findProject(projectRoot);
        assert.strictEqual(configured?.projectRoot, projectRoot);
        assert.deepEqual(yield* service.findProject(projectAlias), configured);
        assert.isNotNull(configured);
        const claim = {
          ...configured!,
          threadId: ThreadId.make("guest-owner"),
          preparationId: CommandId.make("guest-preparation"),
          commit: "ab".repeat(20),
          branch: "guest",
        };
        assert.isFalse(yield* service.isGuestWorkspacePath(fixture));
        assert.isTrue(yield* service.isGuestWorkspacePath(fixture, "subtree"));
        assert.isTrue(yield* service.isGuestWorkspacePath(checkout));
        assert.equal((yield* service.acquire(claim).pipe(Effect.flip)).stage, "guest-create");
        assert.isTrue(yield* fs.exists(held));
        assert.isTrue(yield* service.isGuestWorkspacePath(path.join(alias, "not-created-yet")));
        assert.isTrue(yield* service.isGuestWorkspacePath(indirect));
        assert.equal(
          (yield* service
            .resolveGuestLaunch({
              threadId: claim.threadId,
              cwd: nested,
            })
            .pipe(Effect.flip)).stage,
          "guest-launch",
        );
        assert.equal(
          (yield* service
            .resolveGuestLaunch({
              threadId: ThreadId.make("foreign"),
              cwd: nested,
            })
            .pipe(Effect.flip)).stage,
          "guest-launch",
        );

        const rollback = {
          threadId: claim.threadId,
          preparationId: claim.preparationId,
          path: checkout,
        };
        if (scenario === "rollback before grant") {
          assert.equal((yield* service.rollback(rollback).pipe(Effect.flip)).stage, "guest-stop");
          assert.isTrue(yield* fs.exists(held));
          assert.isTrue(yield* service.isGuestWorkspacePath(checkout));
          yield* Effect.gen(function* () {
            const restarted = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots;
            assert.equal((yield* restarted.acquire(claim).pipe(Effect.flip)).stage, "guest-create");
            assert.equal((yield* restarted.rollback(rollback).pipe(Effect.flip)).stage, "release");
            assert.isTrue(yield* fs.exists(held));
            yield* restarted.rollback(rollback);
          }).pipe(Effect.provide(Layer.fresh(slotsLayer)));
          assert.isFalse(yield* fs.exists(held));
          assert.equal(yield* fs.readFileString(attempts), "create\nremove\nremove\n");
          return;
        }
        assert.deepEqual(yield* service.acquire(claim), { path: checkout, refName: "guest" });
        yield* service.acquire(claim);
        assert.equal(yield* fs.readFileString(attempts), "create\ncreate\n");
        assert.deepEqual(
          yield* service.resolveGuestLaunch({
            threadId: claim.threadId,
            cwd: path.join(alias, "nested"),
          }),
          {
            binary: guestBinary,
            profile: guest.profile,
            leaseId,
            guestCwd: "/workspace/nested",
            hostCwd: fixture,
            providerInstanceId,
            command: guest.command,
            gitCommand: guest.gitCommand,
            gitRelay: guest.gitRelay,
            args: guest.args,
          },
        );
        assert.equal((yield* service.rollback(rollback).pipe(Effect.flip)).stage, "guest-stop");
        assert.isTrue(yield* fs.exists(held));
        assert.isTrue(yield* service.isGuestWorkspacePath(checkout));
        assert.equal(
          (yield* service
            .resolveGuestLaunch({
              threadId: claim.threadId,
              cwd: checkout,
            })
            .pipe(Effect.flip)).stage,
          "guest-launch",
        );
        assert.equal((yield* service.rollback(rollback).pipe(Effect.flip)).stage, "release");
        assert.isTrue(yield* fs.exists(held));
        assert.isTrue(yield* service.isGuestWorkspacePath(checkout));
        yield* service.rollback(rollback);
        assert.isFalse(yield* fs.exists(held));
        assert.isTrue(yield* service.isGuestWorkspacePath(checkout));
        assert.isTrue(yield* service.isGuestWorkspacePath(checkout, "subtree"));
        assert.equal(yield* fs.readFileString(attempts), "create\ncreate\nremove\nremove\n");
      }).pipe(Effect.provide(slotsLayer));
    }).pipe(Effect.provide(fixtureLayer)),
);

it.live(
  "lists reservations without launching helpers and retains them when configuration is unreadable",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      yield* runForkMigrations();
      const fixture = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-sandbox-inventory-" }),
      );
      const projectRoot = path.join(fixture, "project");
      const poolRoot = path.join(fixture, "pool");
      const poolConfig = path.join(fixture, "pool.json");
      const operator = path.join(fixture, "operator.json");
      const binary = path.join(fixture, "must-not-execute");
      yield* fs.makeDirectory(projectRoot);
      yield* fs.makeDirectory(poolRoot);
      yield* fs.writeFileString(binary, "not an executable");
      yield* fs.writeFileString(poolConfig, JSON.stringify({ root: poolRoot, slot_count: 3 }));
      const guest = {
        binary,
        profile: "test-darwin",
        image: `registry.example/guest@sha256:${"a".repeat(64)}`,
        providerInstanceId: "acpRegistry-test",
        command: "/private/provider-command",
        args: ["private-launch-argument"],
      };
      yield* fs.writeFileString(
        operator,
        JSON.stringify({
          projects: [{ projectRoot, poolConfig, binary, repository: "repo", guest }],
        }),
      );
      for (const [threadId, state, deadline, released] of [
        ["expired", "ready", 1, 0],
        ["preparing", "creating", null, 0],
        ["current", "ready", 4_000_000_000_000, 0],
        ["released", "stopped", null, 1],
      ] as const) {
        yield* sql`
        INSERT INTO managed_workspace_slots (
          reservation_id, thread_id, preparation_id, project_root, binary, pool_config,
          pool_root, slot_count, repository, commit_sha, branch, path, released,
          guest_config, guest_state, guest_lease_id, guest_deadline_ms
        ) VALUES (
          ${threadId}, ${threadId}, 'preparation', ${projectRoot}, ${binary}, ${poolConfig},
          ${poolRoot}, 3, 'repo', ${"a".repeat(40)}, 'branch',
          ${state === "creating" ? null : path.join(poolRoot, "slots", threadId)}, ${released},
          ${JSON.stringify(guest)}, ${state}, ${deadline === null ? null : threadId}, ${deadline}
        )
      `;
      }
      const config = ConfigProvider.layer(
        ConfigProvider.fromUnknown({ T3CODE_MANAGED_WORKSPACE_CONFIG: operator }),
      );
      const { inventory, snapshot } = yield* Effect.gen(function* () {
        const service = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots;
        return { inventory: yield* service.inventory, snapshot: yield* service.statusSnapshot };
      }).pipe(Effect.provide(ManagedWorkspaceSlots.layer.pipe(Layer.provide(config))));
      assert.deepEqual(snapshot.inventory, {
        configured: true,
        configurationStatus: "ready",
        configuredPoolCount: 1,
        configuredSlotCount: 3,
        executionModes: ["darwin_vm"],
        profiles: ["test-darwin"],
        recordedReservationCount: 3,
        recordedHostReservationCount: 0,
        recordedVmReservationCount: 3,
        expiredReservationCount: 1,
      });
      assert.deepEqual(snapshot.targets, [
        { binary, profile: "test-darwin", provider: "darwin_vm" },
      ]);
      assert.notInclude(JSON.stringify(snapshot.inventory), fixture);
      assert.notInclude(JSON.stringify(snapshot.inventory), "private");
      assert.equal(inventory.configurationStatus, "ready");
      assert.deepEqual(inventory.projects, [
        {
          projectRoot,
          repository: "repo",
          poolRoot,
          slotCount: 3,
          execution: "darwin_vm",
          profile: "test-darwin",
          providerInstanceId: ProviderInstanceId.make("acpRegistry-test"),
        },
      ]);
      assert.deepEqual(
        inventory.workspaces.map(({ threadId, guestState, expired }) => ({
          threadId,
          guestState,
          expired,
        })),
        [
          { threadId: ThreadId.make("current"), guestState: "ready", expired: false },
          { threadId: ThreadId.make("expired"), guestState: "ready", expired: true },
          { threadId: ThreadId.make("preparing"), guestState: "creating", expired: false },
        ],
      );
      assert.isNull(inventory.workspaces[2]!.path);
      assert.notInclude(JSON.stringify(inventory), "private-launch-argument");
      assert.notInclude(JSON.stringify(inventory), "/private/provider-command");
      assert.notInclude(JSON.stringify(inventory), "must-not-execute");

      yield* fs.writeFileString(operator, "invalid config");
      const recovery = yield* Effect.gen(function* () {
        return yield* (yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots).inventory;
      }).pipe(Effect.provide(ManagedWorkspaceSlots.layer.pipe(Layer.provide(config))));
      assert.equal(recovery.configurationStatus, "error");
      assert.deepEqual(recovery.projects, []);
      assert.deepEqual(recovery.workspaces, inventory.workspaces);

      const unconfigured = yield* Effect.gen(function* () {
        return yield* (yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots).inventory;
      }).pipe(
        Effect.provide(
          ManagedWorkspaceSlots.layer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          ),
        ),
      );
      assert.equal(unconfigured.configurationStatus, "not-configured");
      assert.isFalse(unconfigured.configured);
      assert.deepEqual(unconfigured.workspaces, inventory.workspaces);
    }).pipe(Effect.provide(fixtureLayer), Effect.scoped),
);

it.effect(
  "protects sandbox conversation control roots and their aliases from host workspace access",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      yield* runForkMigrations();
      const fixture = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-control-guard-" }),
      );
      const control = path.join(fixture, "control");
      const alias = path.join(fixture, "alias");
      yield* fs.makeDirectory(control);
      yield* fs.symlink(control, alias);
      yield* sql`INSERT INTO broker_sandbox_conversations (thread_id,resource_id,request_id,project_id,provider_instance_id,control_root,created_at_ms) VALUES ('thread','sandbox','request','project','agent',${control},0)`;
      const service = yield* ManagedWorkspaceSlots.ManagedWorkspaceSlots.pipe(
        Effect.provide(
          ManagedWorkspaceSlots.layer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          ),
        ),
      );
      assert.isTrue(yield* service.isGuestWorkspacePath(control));
      assert.isTrue(yield* service.isGuestWorkspacePath(path.join(control, "future-file")));
      assert.isTrue(yield* service.isGuestWorkspacePath(path.join(alias, "future-file")));
      assert.isTrue(yield* service.isGuestWorkspacePath(fixture, "subtree"));
      assert.isFalse(yield* service.isGuestWorkspacePath(path.join(fixture, "unrelated")));
    }).pipe(Effect.provide(fixtureLayer)),
);
