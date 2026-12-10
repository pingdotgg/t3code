import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicyDocument,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ManagedPolicyFileError } from "@t3tools/shared/managedPolicyFile";

import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import * as ManagedPolicy from "./ManagedPolicy.ts";
import { disallowedDriverReason, providerHostEnvironment } from "./managedProviders.ts";

it.layer(NodeServices.layer)("ManagedPolicy.load", (it) => {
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
          },
        }),
      );
      assert.deepEqual(policy.summary, {
        organization: "Example Corp",
        supportUrl: "https://it.example/t3",
        lockedSettings: ["storageCleanup.logsAfterDays"],
      });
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

  it.effect("passes UI preferences to clients apart from enforced limits", () =>
    Effect.gen(function* () {
      const ui = {
        shell: "plana",
        hidden: ["git", "dev"],
        settingsSections: ["/settings/appearance"],
      };
      const policy = yield* loadFrom(
        JSON.stringify({ schemaVersion: 1, organization: "Example Corp", ui }),
      );
      assert.deepEqual<unknown>(policy.summary?.ui, ui);
      assert.isUndefined(policy.summary?.limits);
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
        const pinned = variable("Https_Proxy", "http://gateway");
        assert.deepEqual(yield* environmentOn("win32"), [pinned]);
        assert.deepEqual(yield* environmentOn("linux"), [
          variable("HTTPS_PROXY", "http://mine"),
          pinned,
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

  it.effect("validates and projects managed clientSettings in the summary", () =>
    Effect.gen(function* () {
      const base = { schemaVersion: 1, organization: "Plana" };
      const clientSettings = {
        toolCallVisibility: { value: "zen", locked: false },
        language: { value: "sv", locked: true },
      };
      const policy = yield* loadFrom(JSON.stringify({ ...base, clientSettings }));
      assert.deepEqual(policy.summary?.clientSettings, clientSettings);

      for (const invalid of [
        { notAClientSetting: { value: true, locked: false } },
        { toolCallVisibility: { value: "not-a-mode", locked: false } },
      ]) {
        yield* loadFrom(JSON.stringify({ ...base, clientSettings: invalid })).pipe(Effect.flip);
      }
    }),
  );

  it.effect("reloads live from a PolicySource and keeps last valid policy on error", () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<{
        readonly document: ManagedPolicyDocument | undefined;
        readonly fail?: boolean;
      }>({
        document: {
          schemaVersion: 1,
          organization: "Plana",
          ui: { shell: "plana", hidden: ["git"] },
        },
      });
      const triggerQueue = yield* Queue.unbounded<void>();
      const sourceLayer = Layer.succeed(
        ManagedPolicy.PolicySource,
        ManagedPolicy.PolicySource.of({
          read: Ref.get(stateRef).pipe(
            Effect.flatMap((state) =>
              state.fail
                ? Effect.fail(new ManagedPolicyFileError({ path: "/live", reason: "broken" }))
                : Effect.succeed({ path: "/live", document: state.document }),
            ),
          ),
          watch: Stream.fromQueue(triggerQueue),
        }),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });

        const changeQueue = yield* (yield* policy.subscribeChanges).pipe(
          Stream.toQueue({ capacity: 16 }),
        );
        yield* policy.watch;

        yield* Ref.set(stateRef, {
          document: {
            schemaVersion: 1,
            organization: "Plana",
            ui: { shell: "plana", hidden: ["git", "dev"] },
            clientSettings: { toolCallVisibility: { value: "zen", locked: true } },
          },
        });
        yield* Queue.offer(triggerQueue, undefined);
        const updated = yield* Queue.take(changeQueue);
        assert.deepEqual(updated.summary?.ui, { shell: "plana", hidden: ["git", "dev"] });
        assert.deepEqual(policy.summary?.clientSettings, {
          toolCallVisibility: { value: "zen", locked: true },
        });

        // A failing reload keeps the previous valid snapshot active.
        yield* Ref.set(stateRef, { document: undefined, fail: true });
        yield* Queue.offer(triggerQueue, undefined);
        yield* policy.reload.pipe(Effect.flip);
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git", "dev"] });

        // Changing startup-only limits during live reload keeps startup limits pinned while
        // still applying live settings and UI updates.
        yield* Ref.set(stateRef, {
          document: {
            schemaVersion: 1,
            organization: "Plana",
            ui: { shell: "default", hidden: [] },
            limits: { telemetry: false },
          },
        });
        const reloadedWithPinnedLimits = yield* policy.reload;
        assert.deepEqual(reloadedWithPinnedLimits.summary?.ui, { shell: "default", hidden: [] });
        assert.strictEqual(policy.summary?.limits, undefined);
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedPolicy.layerFromSource.pipe(Layer.provide(sourceLayer))),
      );
    }),
  );

  it.effect("removing a policy with startup limits clears live rules and keeps the limits", () =>
    Effect.gen(function* () {
      const stateRef = yield* Ref.make<ManagedPolicyDocument | undefined>({
        schemaVersion: 1,
        organization: "Plana",
        ui: { shell: "plana", hidden: ["git"] },
        clientSettings: { language: { value: "sv", locked: true } },
        limits: { telemetry: false },
      });
      const sourceLayer = Layer.succeed(
        ManagedPolicy.PolicySource,
        ManagedPolicy.PolicySource.of({
          read: Ref.get(stateRef).pipe(Effect.map((document) => ({ path: "/live", document }))),
        }),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        yield* Ref.set(stateRef, undefined);
        yield* policy.reload;
        assert.strictEqual(policy.summary?.ui, undefined);
        assert.strictEqual(policy.summary?.clientSettings, undefined);
        assert.deepEqual(policy.document?.limits, { telemetry: false });
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedPolicy.layerFromSource.pipe(Layer.provide(sourceLayer))),
      );
    }),
  );
  it.effect(
    "starts unmanaged on boot 404, reloads limits.providers and maxRuntimeMode live, and pins boot-only limits",
    () =>
      Effect.gen(function* () {
        let reply: "missing" | ManagedPolicyDocument = "missing";
        const fetchStub: typeof globalThis.fetch = async () => {
          if (reply === "missing") return new Response(null, { status: 404 });
          return Response.json(reply, { headers: { etag: '"v1"' } });
        };
        const remoteLayer = ManagedPolicy.layerFromSource.pipe(
          Layer.provide(
            Layer.effect(
              ManagedPolicy.PolicySource,
              ManagedPolicy.makeRemotePolicySource({
                url: "https://policy.example/v1/orgs/acme/policy",
              }),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchStub)),
        );

        const policy = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(remoteLayer),
        );
        assert.strictEqual(policy.summary, undefined);

        // Recovering after a 404 boot applies live UI, settings, maxRuntimeMode, and providers,
        // while boot-only limits (like telemetry) remain pinned until restart.
        reply = {
          schemaVersion: 1,
          organization: "Acme",
          ui: { shell: "plana", hidden: ["git"] },
          clientSettings: { language: { value: "sv", locked: true } },
          limits: {
            telemetry: false,
            maxRuntimeMode: "approval-required",
            providers: {
              allowedDrivers: [ProviderDriverKind.make("claudeAgent")],
            },
          },
        };
        yield* policy.reload;
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.deepEqual(policy.summary?.clientSettings, {
          language: { value: "sv", locked: true },
        });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");
        assert.deepEqual(policy.summary?.limits?.providers?.allowedDrivers, [
          ProviderDriverKind.make("claudeAgent"),
        ]);
        assert.strictEqual(policy.document?.limits?.telemetry, undefined);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to persisted cache on boot outage and fails closed after bounded retries without cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const cachePath = `${dir}/managed-policy-cache.json`;

        // First boot outage without cache: retries boundedly and fails cleanly.
        let outageAttempts = 0;
        const failingLayer = ManagedPolicy.layerFromSource.pipe(
          Layer.provide(
            Layer.effect(
              ManagedPolicy.PolicySource,
              ManagedPolicy.makeRemotePolicySource({
                url: "https://policy.example/v1/orgs/acme/policy",
                cachePath,
                bootRetries: 2,
                bootRetryDelay: 0,
              }),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async () => {
              outageAttempts += 1;
              return new Response("Bad gateway", { status: 502 });
            }),
          ),
        );
        const bootError = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(failingLayer),
          Effect.flip,
        );
        assert.strictEqual(outageAttempts, 3);
        assert.include(bootError.reason, "HTTP 502");

        // Successful load persists the cache to disk.
        const initialDoc: ManagedPolicyDocument = {
          schemaVersion: 1,
          organization: "Acme",
          limits: {
            maxRuntimeMode: "auto-accept-edits",
            providers: { allowedDrivers: [ProviderDriverKind.make("claudeAgent")] },
          },
        };
        const seedLayer = ManagedPolicy.layerFromSource.pipe(
          Layer.provide(
            Layer.effect(
              ManagedPolicy.PolicySource,
              ManagedPolicy.makeRemotePolicySource({
                url: "https://policy.example/v1/orgs/acme/policy",
                cachePath,
                bootRetries: 1,
                bootRetryDelay: 0,
              }),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async () =>
              Response.json(initialDoc, { headers: { etag: '"v1"' } }),
            ),
          ),
        );
        const seeded = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(seedLayer),
        );
        assert.strictEqual(seeded.summary?.limits?.maxRuntimeMode, "auto-accept-edits");

        // Subsequent boot during outage falls back to the persisted cache.
        const fallbackLayer = ManagedPolicy.layerFromSource.pipe(
          Layer.provide(
            Layer.effect(
              ManagedPolicy.PolicySource,
              ManagedPolicy.makeRemotePolicySource({
                url: "https://policy.example/v1/orgs/acme/policy",
                cachePath,
                bootRetries: 1,
                bootRetryDelay: 0,
              }),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async () => {
              throw new TypeError("fetch failed");
            }),
          ),
        );
        const recovered = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(fallbackLayer),
        );
        assert.strictEqual(recovered.summary?.organization, "Acme");
        assert.strictEqual(recovered.summary?.limits?.maxRuntimeMode, "auto-accept-edits");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "redacts sensitive overlay credentials from managed-policy-cache.json and refreshes cleanly after outage recovery",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const cachePath = `${dir}/managed-policy-cache.json`;
        const mcpSecret = "workspace-mcp-secret-token";
        const gatewaySecret = "cf-aig-gateway-secret";
        const liveDocument: ManagedPolicyDocument = {
          schemaVersion: 1,
          organization: "Acme",
          settings: {
            "mcpServers.executor": {
              locked: true,
              value: {
                enabled: true,
                transport: {
                  type: "http",
                  url: "https://executor.example.test/mcp",
                  headers: [
                    {
                      name: "Authorization",
                      value: `Bearer ${mcpSecret}`,
                      sensitive: true,
                    },
                  ],
                },
              },
            },
          },
          limits: {
            providers: {
              instances: {
                [ProviderDriverKind.make("claudeAgent")]: {
                  locked: true,
                  environment: [
                    { name: "ANTHROPIC_BASE_URL", value: "https://gateway.example/anthropic" },
                    {
                      name: "ANTHROPIC_CUSTOM_HEADERS",
                      value: `cf-aig-authorization: Bearer ${gatewaySecret}`,
                      sensitive: true,
                    },
                  ],
                },
              },
            },
          },
        };

        const seedLayer = ManagedPolicy.layerFromSource.pipe(
          Layer.provide(
            Layer.effect(
              ManagedPolicy.PolicySource,
              ManagedPolicy.makeRemotePolicySource({
                url: "https://policy.example/v1/orgs/acme/policy",
                cachePath,
                bootRetries: 1,
                bootRetryDelay: 0,
              }),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async () =>
              Response.json(liveDocument, { headers: { etag: '"v-secrets"' } }),
            ),
          ),
        );
        const seeded = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(seedLayer),
        );
        assert.include(JSON.stringify(seeded.document), mcpSecret);
        assert.include(JSON.stringify(seeded.document), gatewaySecret);

        const persistedRaw = yield* fs.readFileString(cachePath);
        assert.notInclude(persistedRaw, mcpSecret);
        assert.notInclude(persistedRaw, gatewaySecret);
        assert.include(persistedRaw, "https://executor.example.test/mcp");
        assert.include(persistedRaw, "https://gateway.example/anthropic");

        // Boot outage falls back to redacted cache, and recovery fetches full live secrets (no 304).
        let phase: "outage" | "recovered" = "outage";
        let sawIfNoneMatch = false;
        const recoveryLayer = ManagedPolicy.layerFromSource.pipe(
          Layer.provide(
            Layer.effect(
              ManagedPolicy.PolicySource,
              ManagedPolicy.makeRemotePolicySource({
                url: "https://policy.example/v1/orgs/acme/policy",
                cachePath,
                bootRetries: 0,
                bootRetryDelay: 0,
              }),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async (input) => {
              const req = new Request(input);
              if (req.headers.get("if-none-match") !== null) {
                sawIfNoneMatch = true;
              }
              if (phase === "outage") throw new TypeError("fetch failed");
              return Response.json(liveDocument, { headers: { etag: '"v-secrets"' } });
            }),
          ),
        );
        const policy = yield* Effect.service(ManagedPolicy.ManagedPolicy).pipe(
          Effect.provide(recoveryLayer),
        );
        assert.notInclude(JSON.stringify(policy.document), mcpSecret);
        assert.notInclude(JSON.stringify(policy.document), gatewaySecret);
        assert.deepEqual(
          policy.summary?.limits?.providers?.lockedInstanceFields?.[
            ProviderDriverKind.make("claudeAgent")
          ],
          ["environment.ANTHROPIC_BASE_URL", "environment.ANTHROPIC_CUSTOM_HEADERS"],
        );

        phase = "recovered";
        yield* policy.reload;
        assert.isFalse(sawIfNoneMatch);
        assert.include(JSON.stringify(policy.document), mcpSecret);
        assert.include(JSON.stringify(policy.document), gatewaySecret);
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the last valid remote policy active on a mid-run 404 or outage", () =>
    Effect.gen(function* () {
      let reply: "unreachable" | "missing" | ManagedPolicyDocument = {
        schemaVersion: 1,
        organization: "Acme",
        ui: { shell: "plana", hidden: ["git"] },
        clientSettings: { language: { value: "sv", locked: true } },
        limits: {
          maxRuntimeMode: "approval-required",
          providers: {
            allowedDrivers: [ProviderDriverKind.make("claudeAgent")],
          },
        },
      };
      const fetchStub: typeof globalThis.fetch = async () => {
        if (reply === "unreachable") throw new TypeError("fetch failed");
        if (reply === "missing") return new Response(null, { status: 404 });
        return Response.json(reply, { headers: { etag: '"v1"' } });
      };
      const remoteLayer = ManagedPolicy.layerFromSource.pipe(
        Layer.provide(
          Layer.effect(
            ManagedPolicy.PolicySource,
            ManagedPolicy.makeRemotePolicySource({
              url: "https://policy.example/v1/orgs/acme/policy",
            }),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchStub)),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");

        // A mid-run 404 after a previously valid policy must fail as unavailable and keep
        // active locks, UI, and startup limits intact instead of dropping to unmanaged.
        reply = "missing";
        yield* policy.reload.pipe(Effect.flip);
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.deepEqual(policy.summary?.clientSettings, {
          language: { value: "sv", locked: true },
        });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");

        // A mid-run outage also preserves the last valid policy.
        reply = "unreachable";
        yield* policy.reload.pipe(Effect.flip);
        assert.deepEqual(policy.summary?.ui, { shell: "plana", hidden: ["git"] });
        assert.strictEqual(policy.summary?.limits?.maxRuntimeMode, "approval-required");
      }).pipe(Effect.provide(remoteLayer));
    }).pipe(Effect.scoped),
  );

  it.effect("serializes concurrent reload calls", () =>
    Effect.gen(function* () {
      const readCount = yield* Ref.make(0);
      const inFlight = yield* Ref.make(0);
      const maxInFlight = yield* Ref.make(0);
      const firstReloadStarted = yield* Deferred.make<void>();
      const releaseFirstReload = yield* Deferred.make<void>();

      const sourceLayer = Layer.succeed(
        ManagedPolicy.PolicySource,
        ManagedPolicy.PolicySource.of({
          read: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(readCount, (n) => n + 1);
            if (count === 1) {
              return {
                path: "/live",
                document: { schemaVersion: 1, organization: "Acme", ui: { hidden: [] } },
              };
            }
            const active = yield* Ref.updateAndGet(inFlight, (n) => n + 1);
            yield* Ref.update(maxInFlight, (max) => Math.max(max, active));
            if (count === 2) {
              yield* Deferred.succeed(firstReloadStarted, undefined);
              yield* Deferred.await(releaseFirstReload);
            }
            yield* Ref.update(inFlight, (n) => n - 1);
            return {
              path: "/live",
              document: {
                schemaVersion: 1,
                organization: "Acme",
                ui: { hidden: count === 2 ? ["git"] : ["git", "dev"] },
              },
            };
          }),
        }),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        const first = yield* Effect.forkChild(policy.reload);
        yield* Deferred.await(firstReloadStarted);
        const second = yield* Effect.forkChild(policy.reload);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseFirstReload, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        assert.strictEqual(yield* Ref.get(maxInFlight), 1);
        assert.deepEqual(policy.summary?.ui, { hidden: ["git", "dev"] });
      }).pipe(
        Effect.scoped,
        Effect.provide(ManagedPolicy.layerFromSource.pipe(Layer.provide(sourceLayer))),
      );
    }),
  );
});
