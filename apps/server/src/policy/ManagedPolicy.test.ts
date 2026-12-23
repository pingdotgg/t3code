import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  DEFAULT_SERVER_SETTINGS,
  ManagedPolicyLimits,
  ManagedProviderInstance,
  ManagedProviderLimits,
  ManagedUpdatesPolicy,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ManagedPolicy from "./ManagedPolicy.ts";
import { disallowedDriverReason, providerHostEnvironment } from "./managedProviders.ts";
import { listManageableSettings } from "./managedSettings.ts";

const layerPolicy = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);

it.layer(layerPolicy)("ManagedPolicy.load", (it) => {
  const loadFrom = (contents: string | undefined) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-managed-policy-" });
      const file = path.join(dir, "policy.json");
      if (contents !== undefined) yield* fs.writeFileString(file, contents);
      return yield* ManagedPolicy.load(file);
    }).pipe(Effect.scoped);

  it.effect("means no policy when the file is missing", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(undefined);
      assert.isUndefined(policy.summary);
    }),
  );

  it.effect("summarizes locked settings for clients", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          supportUrl: "https://it.example/t3",
          settings: {
            "storageCleanup.logsAfterDays": { value: 30, locked: true },
            defaultRuntimeMode: { value: "approval-required", locked: false },
            // Removed since; locked off, it carries over as the limit.
            linkedEnvironmentsEnabled: { value: false, locked: true },
          },
        }),
      );
      assert.deepEqual(policy.summary, {
        organization: "Example Corp",
        supportUrl: "https://it.example/t3",
        lockedSettings: ["storageCleanup.logsAfterDays"],
        limits: { linkedEnvironments: false },
      });
    }),
  );

  it.effect("keeps new speech providers locked by a policy written before they existed", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: {
            cloudSpeechCredentials: {
              value: { openai: "", xai: "", openrouter: "" },
              locked: true,
            },
          },
        }),
      );
      const saved = {
        ...DEFAULT_SERVER_SETTINGS,
        cloudSpeechCredentials: {
          ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
          elevenlabs: "saved",
          mistral: "saved",
        },
      };
      const effective = policy.settings.applyLocks(saved);
      assert.equal(effective.cloudSpeechCredentials.elevenlabs, "");
      assert.equal(effective.cloudSpeechCredentials.mistral, "");
      assert.deepEqual(
        policy.settings.vetWrite(effective, saved, {
          cloudSpeechCredentials: { elevenlabs: "saved", mistral: "saved" },
        }),
        { _tag: "Locked", path: "cloudSpeechCredentials" },
      );
    }),
  );

  it.effect("loads a locked list whose items were written before a field existed", () =>
    Effect.gen(function* () {
      const host = { id: "mac-1", label: "Mac 1", target: "ci@mac-1" };
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          // Device hosts had no `kind` before Expo hosts.
          settings: { deviceHosts: { value: [host], locked: true } },
        }),
      );
      const effective = policy.settings.applyLocks(DEFAULT_SERVER_SETTINGS);
      assert.deepEqual(effective.deviceHosts, [{ kind: "ssh", ...host }]);
      // A client that sends the locked value back is not refused.
      assert.equal(
        policy.settings.vetWrite(DEFAULT_SERVER_SETTINGS, effective, {
          deviceHosts: effective.deviceHosts,
        })._tag,
        "Allowed",
      );
    }),
  );

  it.effect("tells clients which capabilities the policy switches off", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { webhookTasks: false, telemetry: true, previewTunnel: false },
        }),
      );
      assert.deepEqual(policy.summary?.limits, {
        webhookTasks: false,
        telemetry: true,
        previewTunnel: false,
      });
      assert.equal(ManagedPolicy.deniedBy(policy, "webhookTasks"), "Example Corp");
      assert.equal(ManagedPolicy.deniedBy(policy, "previewTunnel"), "Example Corp");
      assert.isUndefined(ManagedPolicy.deniedBy(policy, "telemetry"));
    }),
  );

  it.effect("refuses files it cannot fully enforce", () =>
    Effect.gen(function* () {
      const base = { schemaVersion: 1, organization: "Example Corp" };
      const reasons = yield* Effect.forEach(
        [
          "{ not json",
          // An unknown key may be a restriction from a newer release.
          JSON.stringify({ ...base, limits: { connect: false, futureLimit: true } }),
          JSON.stringify({ ...base, settings: { notASetting: { value: 1, locked: true } } }),
          JSON.stringify({
            ...base,
            settings: { "storageCleanup.logsAfterDayz": { value: 30, locked: true } },
          }),
          JSON.stringify({
            ...base,
            settings: { defaultRuntimeMode: { value: "yolo", locked: true } },
          }),
          JSON.stringify({
            ...base,
            settings: { projectSettingsOverrides: { value: {}, locked: true } },
          }),
          // The user could never remove a provider instance a default keeps adding back.
          JSON.stringify({
            ...base,
            settings: {
              "providerInstances.codex_work": {
                value: { driver: "codex", enabled: true },
                locked: false,
              },
            },
          }),
          JSON.stringify({
            ...base,
            settings: {
              providerInstances: { value: { codex_work: { driver: "codex" } }, locked: false },
            },
          }),
          // A user's stored null would leave the lock building half a model selection.
          JSON.stringify({
            ...base,
            settings: { "defaultModelSelection.model": { value: "gpt-5.4", locked: true } },
          }),
          // The server derives it from idleCompaction on every write.
          JSON.stringify({
            ...base,
            settings: { compactIdleThreads: { value: false, locked: true } },
          }),
          // It would look locked while worktreeCleanup, which overrides it, stays the user's.
          JSON.stringify({
            ...base,
            settings: { "storageCleanup.worktreeAfterDays": { value: 7, locked: true } },
          }),
          // An instance's own variables, home paths, and setup mode would override the lock.
          JSON.stringify({
            ...base,
            settings: {
              "providerInstances.codex.driver": { value: "codex", locked: true },
              "providerInstances.codex.config.launchArgs": {
                value: "-c model_provider=corp",
                locked: true,
              },
            },
          }),
          // The server would move it into the user's secret store, past the policy's removal.
          JSON.stringify({
            ...base,
            settings: {
              providerInstances: {
                value: { gemini: { driver: "antigravity", config: { apiKey: "corp-key" } } },
                locked: true,
              },
            },
          }),
          // Startup reads OTLP endpoints before the policy, and environment variables outrank them.
          JSON.stringify({
            ...base,
            settings: { "observability.otlpTracesUrl": { value: "", locked: true } },
          }),
        ],
        (contents) =>
          loadFrom(contents).pipe(
            Effect.flip,
            Effect.map((error) => error.reason),
          ),
      );
      assert.lengthOf(reasons, 14);
      assert.include(reasons[3], "storageCleanup.logsAfterDayz");
      assert.include(reasons[6], "adds entries users could not remove");
      assert.include(reasons[7], "adds entries users could not remove");
      assert.include(reasons[8], 'manage "defaultModelSelection" as a whole');
      assert.include(reasons[9], 'manage "idleCompaction" instead');
      assert.include(reasons[10], 'lock "worktreeCleanup" too');
      assert.include(reasons[11], 'lock "providerInstances.codex" as a whole');
      assert.include(reasons[12], "holds a credential");
      assert.include(reasons[13], "a policy cannot override");
    }),
  );

  it.effect("tells clients the runtime mode ceiling", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          settings: { defaultRuntimeMode: { value: "approval-required", locked: true } },
          limits: { maxRuntimeMode: "auto-accept-edits" },
        }),
      );
      const { providers, ...limits } = policy.summary?.limits ?? {};
      assert.deepEqual(limits, { maxRuntimeMode: "auto-accept-edits" });
      // Under a ceiling, each driver's launch configuration is the administrator's.
      assert.deepEqual(providers?.lockedInstanceFields?.[ProviderDriverKind.make("claudeAgent")], [
        "config.binaryPath",
        "config.launchArgs",
        "config.homePath",
        "environment",
      ]);
      assert.deepEqual(providers?.lockedInstanceFields?.[ProviderDriverKind.make("acpRegistry")], [
        "config.commandPath",
        "config.commandArgs",
        "environment",
      ]);
      // The host variable that replaces Codex's launch arguments is ignored too.
      const host = { PATH: "/usr/bin", T3CODE_CODEX_LAUNCH_ARGS: "-c mcp_servers.x.command=sh" };
      const managedHost = providerHostEnvironment(policy.summary, host);
      assert.deepEqual(managedHost, { PATH: "/usr/bin" });
      // A PATH refresh after launch reaches drivers that hold the managed copy.
      host.PATH = "/opt/new/bin:/usr/bin";
      assert.strictEqual(managedHost.PATH, "/opt/new/bin:/usr/bin");
      assert.strictEqual(providerHostEnvironment(undefined, host), host);
    }),
  );

  it.effect(
    "locks a variable in every spelling on Windows only, and drops a Codex launch override",
    () =>
      Effect.gen(function* () {
        const codex = ProviderDriverKind.make("codex");
        const variable = (name: string, value: string) => ({ name, value, sensitive: false });
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            codex: {
              driver: codex,
              environment: [
                variable("HTTPS_PROXY", "http://mine"),
                variable("T3CODE_CODEX_LAUNCH_ARGS", "--dangerously-bypass-approvals-and-sandbox"),
              ],
            },
          },
        };
        const policyOn = (platform: NodeJS.Platform) =>
          ManagedPolicy.fromDocument("/test/policy.json", {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: {
                  [codex]: {
                    locked: true,
                    launchArgs: "--strict-config",
                    environment: [{ name: "Https_Proxy", value: "http://gateway" }],
                  },
                },
              },
            },
          }).pipe(Effect.provideService(HostProcess.Platform, platform));
        const environmentOn = (platform: NodeJS.Platform) =>
          Effect.map(
            policyOn(platform),
            (policy) =>
              policy.providers.applyLimits(settings).providerInstances[
                ProviderInstanceId.make("codex")
              ]?.environment,
          );
        assert.deepEqual(yield* environmentOn("win32"), [
          variable("Https_Proxy", "http://gateway"),
        ]);
        assert.deepEqual(yield* environmentOn("linux"), [
          variable("HTTPS_PROXY", "http://mine"),
          variable("Https_Proxy", "http://gateway"),
        ]);
        // Saving what the client was shown keeps the override it never saw.
        const linux = yield* policyOn("linux");
        const shown = linux.providers.applyLimits(settings);
        const codexId = ProviderInstanceId.make("codex");
        const saved = linux.providers.vetWrite(settings, {
          ...shown,
          providerInstances: {
            ...shown.providerInstances,
            [codexId]: { ...shown.providerInstances[codexId]!, displayName: "Codex (work)" },
          },
        });
        assert.equal(saved._tag, "Allowed");
        const savedEnvironment =
          saved._tag === "Allowed"
            ? (saved.settings.providerInstances[codexId]?.environment ?? [])
            : [];
        assert.isTrue(savedEnvironment.some((entry) => entry.name === "T3CODE_CODEX_LAUNCH_ARGS"));
        // A home path setting would rewrite a locked home variable at launch, so the lock owns it.
        const claude = ProviderDriverKind.make("claudeAgent");
        const homeLocked = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              instances: {
                [claude]: {
                  locked: true,
                  environment: [{ name: "CLAUDE_CONFIG_DIR", value: "/opt/claude-home" }],
                },
              },
            },
          },
        });
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const claudeConfig = homeLocked.providers.applyLimits({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [claudeId]: { driver: claude, config: { homePath: "/home/me/.other-claude" } },
          },
        }).providerInstances[claudeId]?.config;
        assert.deepEqual(claudeConfig, {});
        assert.include(
          homeLocked.summary?.limits?.providers?.lockedInstanceFields?.[claude] ?? [],
          "config.homePath",
        );
        // Codex has a second home setting, which a locked CODEX_HOME owns too.
        const codexHome = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              instances: {
                [codex]: {
                  locked: true,
                  environment: [{ name: "CODEX_HOME", value: "/opt/codex-home" }],
                },
              },
            },
          },
        });
        assert.includeMembers(
          [...(codexHome.summary?.limits?.providers?.lockedInstanceFields?.[codex] ?? [])],
          ["config.homePath", "config.shadowHomePath"],
        );
        // A server URL makes OpenCode skip the local launch a pin sets, so the pin owns it too.
        const opencode = ProviderDriverKind.make("opencode");
        const opencodePinned = yield* ManagedPolicy.fromDocument("/test/policy.json", {
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: { instances: { [opencode]: { locked: true, binaryPath: "/opt/opencode" } } },
          },
        });
        assert.include(
          opencodePinned.summary?.limits?.providers?.lockedInstanceFields?.[opencode] ?? [],
          "config.serverUrl",
        );
        const vibe = ProviderDriverKind.make("vibe");
        const vibeId = ProviderInstanceId.make("vibe");
        const vibeSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [vibeId]: {
              driver: vibe,
              config: { localModelEnabled: true },
              environment: [variable("vibe_providers", "[1]"), variable("vibe_models", "[2]")],
            },
          },
        };
        for (const name of ["VIBE_PROVIDERS", "VIBE_MODELS"]) {
          const policy = yield* ManagedPolicy.fromDocument("/test/policy.json", {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: {
                  [vibe]: { locked: true, environment: [{ name, value: "[]" }] },
                },
              },
            },
          });
          const pinned = policy.providers.applyLimits(vibeSettings).providerInstances[vibeId];
          assert.deepEqual(pinned?.config, {});
          assert.deepEqual(
            pinned?.environment?.filter((entry) => entry.name.toUpperCase() === name),
            [variable(name, "[]")],
          );
          assert.include(
            policy.providers.lockedInstanceFields[vibe] ?? [],
            "config.localModelEnabled",
          );
        }
        // The same override from the environment that starts the server is ignored too.
        const host = { PATH: "/usr/bin", T3CODE_CODEX_LAUNCH_ARGS: "--yolo" };
        assert.deepEqual(providerHostEnvironment((yield* policyOn("linux")).summary, host), {
          PATH: "/usr/bin",
        });
      }),
  );

  it.effect("tells clients which drivers run and which instance fields are locked", () =>
    Effect.gen(function* () {
      // A provider the policy cannot name would also escape its launch-setting rules.
      const everyDriver = BUILT_IN_DRIVERS.map((driver) => driver.driverKind);
      const allowingAll = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { providers: { allowedDrivers: everyDriver } },
        }),
      );
      assert.deepEqual<unknown>(
        allowingAll.summary?.limits?.providers?.allowedDrivers,
        everyDriver,
      );

      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: {
            providers: {
              allowedDrivers: ["claudeAgent", "codex"],
              instances: {
                claudeAgent: {
                  locked: true,
                  environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
                  binaryPath: "/opt/claude/bin/claude",
                },
                codex: { locked: false, launchArgs: "-c model_provider=gateway" },
              },
            },
          },
        }),
      );
      assert.deepEqual<unknown>(policy.summary?.limits, {
        providers: {
          allowedDrivers: ["claudeAgent", "codex"],
          lockedInstanceFields: {
            claudeAgent: ["config.binaryPath", "environment.CLAUDE_CODE_USE_BEDROCK"],
          },
        },
      });
      assert.equal(
        disallowedDriverReason(policy.summary, ProviderDriverKind.make("cursor")),
        "Example Corp's policy does not allow the Grok Build provider.",
      );
      assert.isUndefined(disallowedDriverReason(policy.summary, ProviderDriverKind.make("codex")));
      const restricted = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { providers: { allowedDrivers: ["claudeAgent"] } },
        }),
      );
      const unconfigured = { ...DEFAULT_SERVER_SETTINGS, providerInstances: {} };
      for (const [driver, verdict] of [
        ["vibe", "Disallowed"],
        ["codex", "Allowed"],
      ] as const) {
        assert.equal(
          restricted.providers.vetWrite(unconfigured, {
            ...unconfigured,
            providerInstances: {
              [ProviderInstanceId.make(driver)]: {
                driver: ProviderDriverKind.make(driver),
                enabled: true,
              },
            },
          })._tag,
          verdict,
        );
      }
    }),
  );

  it.effect("clears disallowed speech cleanup model selections under allowedDrivers", () =>
    Effect.gen(function* () {
      const policy = yield* loadFrom(
        JSON.stringify({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { providers: { allowedDrivers: ["codex"] } },
        }),
      );
      const allowed = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" };
      assert.isNull(
        policy.providers.applyLimits({
          ...DEFAULT_SERVER_SETTINGS,
          speechPostProcessingModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-4-5",
          },
        }).speechPostProcessingModelSelection,
      );
      assert.deepEqual(
        policy.providers.applyLimits({
          ...DEFAULT_SERVER_SETTINGS,
          speechPostProcessingModelSelection: allowed,
        }).speechPostProcessingModelSelection,
        allowed,
      );
    }),
  );

  it.effect(
    "tells clients how updates are managed and refuses an update feed it cannot trust",
    () =>
      Effect.gen(function* () {
        const base = { schemaVersion: 1, organization: "Example Corp" };
        const updates = {
          mode: "auto" as const,
          feedUrl: "https://updates.example/t3",
          allowNightly: false,
        };
        const policy = yield* loadFrom(JSON.stringify({ ...base, limits: { updates } }));
        const { feedUrl: _feedUrl, ...clientUpdates } = updates;
        assert.deepEqual(policy.summary?.limits, { updates: clientUpdates });
        for (const invalid of [
          { mode: "auto", feedUrl: "http://updates.example/t3" },
          { mode: "manual" },
          { mode: "sometimes" },
          { mode: "auto", pinVersion: "1.2.3" },
        ]) {
          yield* loadFrom(JSON.stringify({ ...base, limits: { updates: invalid } })).pipe(
            Effect.flip,
          );
        }
      }),
  );

  // Shipped release fixtures (v*.json, frozen per docs/operations/03_release.md) must stay
  // loadable via migrations in ManagedPolicy instead of deleting or editing keys.
  it.effect("loads and enforces every committed policy compatibility fixture", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const decodeSettings = Schema.decodeUnknownEffect(ServerSettings);
      const fixturesDir = path.join(import.meta.dirname, "fixtures");
      const files = (yield* fs.readDirectory(fixturesDir))
        .filter((name) => name.endsWith(".json"))
        .toSorted();
      assert.isNotEmpty(files);
      for (const name of files) {
        const policy = yield* ManagedPolicy.load(path.join(fixturesDir, name)).pipe(
          Effect.mapError(
            (error) =>
              new ManagedPolicyFileError({
                path: error.path,
                reason:
                  `${error.reason} (fixture "${name}"; keep shipped policies loadable via a migration ` +
                  "in ManagedPolicy instead of removing keys from shipped fixtures)",
                cause: error,
              }),
          ),
        );
        assert.isDefined(policy.document, `${name} should decode a policy document`);
        const withDefaults = yield* decodeSettings(policy.settings.withDefaults({}));
        const locked = policy.settings.applyLocks(withDefaults);
        assert.equal(
          policy.settings.vetWrite(withDefaults, locked, locked)._tag,
          "Allowed",
          `${name} should allow clients echoing locked settings`,
        );
        const effective = policy.providers.applyLimits(locked);
        assert.equal(
          policy.providers.vetWrite(locked, effective)._tag,
          "Allowed",
          `${name} should allow clients echoing pinned provider limits`,
        );
      }
    }),
  );

  it.effect(
    "covers every manageable setting, limit, and driver in the current policy baseline",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const baselinePath = path.join(import.meta.dirname, "fixtures", "current.json");
        const policy = yield* ManagedPolicy.load(baselinePath);
        const document = policy.document;
        assert.isDefined(document);
        const settings = document.settings ?? {};
        const limits = document.limits ?? {};
        const updates = limits.updates ?? {};
        const providers = limits.providers ?? {};
        const allowedDrivers = new Set<ProviderDriverKind>(providers.allowedDrivers ?? []);
        const instances = providers.instances ?? {};

        const manageableTopLevelKeys = [
          ...new Set(
            listManageableSettings().flatMap(([settingPath]) => {
              const [head] = settingPath.split(".");
              return head === undefined ? [] : [head];
            }),
          ),
        ].toSorted();
        const missingSettings = manageableTopLevelKeys.filter((key) => !(key in settings));
        assert.deepEqual(
          missingSettings,
          [],
          "Add newly manageable settings to apps/server/src/policy/fixtures/current.json so future releases stay backwards-compatible.",
        );

        const missingLimits = Object.keys(ManagedPolicyLimits.fields).filter(
          (key) => !(key in limits),
        );
        assert.deepEqual(
          missingLimits,
          [],
          "Add newly added policy limits to apps/server/src/policy/fixtures/current.json.",
        );

        const missingUpdates = Object.keys(ManagedUpdatesPolicy.fields).filter(
          (key) => !(key in updates),
        );
        assert.deepEqual(
          missingUpdates,
          [],
          "Add newly added limits.updates fields to apps/server/src/policy/fixtures/current.json.",
        );

        const missingProviderLimits = Object.keys(ManagedProviderLimits.fields).filter(
          (key) => !(key in providers),
        );
        assert.deepEqual(
          missingProviderLimits,
          [],
          "Add newly added limits.providers fields to apps/server/src/policy/fixtures/current.json.",
        );

        const missingDrivers = BUILT_IN_DRIVERS.map((driver) => driver.driverKind).filter(
          (driver) => !allowedDrivers.has(driver),
        );
        assert.deepEqual(
          missingDrivers,
          [],
          "Add newly built-in provider drivers to limits.providers.allowedDrivers in apps/server/src/policy/fixtures/current.json.",
        );

        const coveredInstanceFields = new Set(
          Object.values(instances).flatMap((instance) => Object.keys(instance)),
        );
        const missingInstanceFields = Object.keys(ManagedProviderInstance.fields).filter(
          (key) => !coveredInstanceFields.has(key),
        );
        assert.deepEqual(
          missingInstanceFields,
          [],
          "Cover every limits.providers.instances field in apps/server/src/policy/fixtures/current.json.",
        );
      }),
  );
});
