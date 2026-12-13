import { assert, it } from "@effect/vitest";
import type { Model } from "@microsoft/copilot-sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { resolveQuotaResetDate, type CopilotSdkClient } from "./copilotSdkClient.ts";
import { GitHubCopilotSettings } from "../settings.ts";
import {
  checkGitHubCopilotProviderStatus,
  gitHubCopilotAuth,
  gitHubCopilotModels,
  gitHubCopilotSkills,
  gitHubCopilotSlashCommands,
  gitHubCopilotUsageLimits,
  probeGitHubCopilotSkills,
  readGitHubCopilotAccount,
} from "./status.ts";

const model = (overrides: Partial<Model>) =>
  ({ id: "m", name: "M", capabilities: {}, ...overrides }) as Model;

it("offers a context choice only for models with a long context window", () => {
  const [tiered, plain] = gitHubCopilotModels({
    models: [
      model({
        id: "tiered",
        billing: {
          tokenPrices: { maxPromptTokens: 168_000, longContext: { maxPromptTokens: 1_000_000 } },
        },
      }),
      model({ id: "plain" }),
    ],
  });
  const [descriptor] = tiered?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(descriptor?.id, "context_tier");
  assert.deepEqual(
    descriptor?.type === "select"
      ? descriptor.options.map((option) => ({
          id: option.id,
          label: option.label,
          isDefault: option.isDefault ?? false,
        }))
      : [],
    [
      { id: "default", label: "Default (168K)", isDefault: true },
      { id: "long_context", label: "Long (1M)", isDefault: false },
    ],
  );
  assert.deepEqual(plain?.capabilities?.optionDescriptors ?? [], []);
});

it("lists only usable models, each with its own reasoning levels and advertised Auto tiers", () => {
  const models = gitHubCopilotModels({
    models: [
      model({
        id: "fast",
        name: "Fast",
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
      }),
      model({ id: "auto", name: "Auto" }),
      model({ id: "plain", name: "Plain" }),
      model({ id: "blocked", policy: { state: "disabled", terms: "" } }),
    ],
    auto: {
      defaultTier: "balance",
      tiers: [
        {
          id: "balance",
          displayName: "Standard",
          description: "Balanced routing",
          type: "fusion",
          status: { enabled: true, pickerVisible: true },
        },
        {
          id: "hydrafusion",
          displayName: "High",
          description: "Higher capability",
          type: "fusion",
          status: { enabled: true },
        },
        {
          id: "hidden",
          displayName: "Hidden",
          description: "Not shown in picker",
          type: "fusion",
          status: { enabled: true, pickerVisible: false },
        },
        {
          id: "disabled",
          displayName: "Disabled",
          description: "Unavailable",
          type: "fusion",
          status: { enabled: false, pickerVisible: true },
        },
      ],
    },
  });

  assert.deepEqual(
    models.map((entry) => entry.slug),
    ["fast", "auto", "plain"],
  );
  const [descriptor] = models[0]?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(descriptor?.id, "reasoning_effort");
  const [autoTierDescriptor] = models[1]?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(autoTierDescriptor?.id, "auto_tier");
  assert.deepEqual(
    autoTierDescriptor?.type === "select"
      ? autoTierDescriptor.options.map((option) => ({
          id: option.id,
          label: option.label,
          isDefault: option.isDefault ?? false,
        }))
      : [],
    [
      { id: "balance", label: "Standard", isDefault: true },
      { id: "hydrafusion", label: "High", isDefault: false },
    ],
  );
  assert.deepEqual(models[2]?.capabilities?.optionDescriptors, []);
});

it("maps finite Copilot quota snapshots and skips unlimited entitlements", () => {
  const limits = gitHubCopilotUsageLimits(
    {
      quotaSnapshots: {
        chat: {
          isUnlimitedEntitlement: true,
          entitlementRequests: -1,
          usedRequests: 0,
          usageAllowedWithExhaustedQuota: true,
          remainingPercentage: 100,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
        },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 1000,
          usedRequests: 250,
          usageAllowedWithExhaustedQuota: false,
          remainingPercentage: 75,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
          resetDate: "2026-12-01T00:00:00.000Z",
        },
      },
    },
    "2026-11-15T12:00:00.000Z",
  );

  assert.deepEqual(limits.windows, [
    {
      id: "premium_interactions",
      kind: "monthly",
      label: "Premium requests",
      usedPercent: 25,
      resetsAt: "2026-12-01T00:00:00.000Z",
      windowDurationMins: 30 * 24 * 60,
    },
  ]);
});

it("recovers account quota reset date when getQuota leaks snapshot timestamp_utc", () => {
  assert.strictEqual(
    resolveQuotaResetDate({
      entryResetDate: "2026-12-01T09:53:31.770Z",
      snapshotTimestamp: "2026-12-01T09:53:31.770Z",
      accountResetDate: "2027-01-01T00:00:00.000Z",
      nowMs: Date.parse("2026-12-01T09:57:00.000Z"),
    }),
    "2027-01-01T00:00:00.000Z",
  );
  assert.strictEqual(
    resolveQuotaResetDate({
      entryResetDate: "2026-12-08T00:00:00.000Z",
      snapshotTimestamp: "2026-12-01T09:53:31.770Z",
      accountResetDate: "2027-01-01T00:00:00.000Z",
      nowMs: Date.parse("2026-12-01T09:57:00.000Z"),
    }),
    "2026-12-08T00:00:00.000Z",
  );
});

it("keeps one /compact, since T3 runs compaction itself", () => {
  const commands = gitHubCopilotSlashCommands([
    { name: "compact", description: "Copilot's" },
    { name: "usage", description: "Show usage" },
  ]);

  assert.deepEqual(
    commands.map((command) => command.name),
    ["compact", "usage"],
  );
});

it("reports the signed-in account", () => {
  assert.deepEqual(gitHubCopilotAuth({ isAuthenticated: true, login: "octocat" }), {
    status: "authenticated",
    label: "octocat",
  });
  assert.deepEqual(gitHubCopilotAuth({ isAuthenticated: false }), { status: "unauthenticated" });
});

const probeClient = (overrides: Partial<CopilotSdkClient>) =>
  ({
    start: async () => undefined,
    authStatus: async () => ({ isAuthenticated: false }),
    stop: async () => undefined,
    forceStop: async () => undefined,
    ...overrides,
  }) as CopilotSdkClient;

it.effect("force stops a CLI that never finishes its handshake", () =>
  Effect.gen(function* () {
    let forced = false;
    const probe = yield* readGitHubCopilotAccount(
      probeClient({
        start: () => new Promise(() => undefined),
        forceStop: async () => {
          forced = true;
        },
      }),
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust("30 seconds");

    assert.isTrue(Option.isNone(yield* Fiber.join(probe)));
    assert.isTrue(forced);
  }),
);

it.effect("force stops a CLI that will not shut down", () =>
  Effect.gen(function* () {
    let forced = false;
    const stopping = yield* Deferred.make<void>();
    const probe = yield* readGitHubCopilotAccount(
      probeClient({
        stop: () => {
          Deferred.doneUnsafe(stopping, Exit.void);
          return new Promise(() => undefined);
        },
        forceStop: async () => {
          forced = true;
        },
      }),
    ).pipe(Effect.forkChild);

    yield* Deferred.await(stopping);
    yield* TestClock.adjust("2 seconds");

    assert.isTrue(Option.isSome(yield* Fiber.join(probe)));
    assert.isTrue(forced);
  }),
);

const decodeSettings = Schema.decodeSync(GitHubCopilotSettings);

/** A Copilot CLI that only answers `--version`, which the status check runs before the SDK. */
const fakeCopilot = Effect.fnUntraced(function* (version: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fake-copilot-" });
  if ((yield* HostProcess.Platform) === "win32") {
    const command = path.join(directory, "copilot.cmd");
    yield* fileSystem.writeFileString(command, `@echo GitHub Copilot CLI ${version}.\r\n`);
    return command;
  }
  const command = path.join(directory, "copilot");
  yield* fileSystem.writeFileString(command, `#!/bin/sh\necho "GitHub Copilot CLI ${version}."\n`);
  yield* fileSystem.chmod(command, 0o755);
  return command;
});

it.effect(
  "refuses a CLI version the compatibility policy rates broken, and names what to update",
  () =>
    Effect.gen(function* () {
      const binaryPath = yield* fakeCopilot("1.0.100");
      let started = false;
      const rated: Array<string> = [];
      const result = yield* checkGitHubCopilotProviderStatus(
        decodeSettings({ enabled: true, binaryPath }),
        {},
        (driver, version) => {
          rated.push(`${driver}@${version}`);
          return Effect.succeed({
            status: "broken",
            message: null,
            recommendedVersion: null,
            recommendedRange: ">=1.0.113",
          });
        },
        () => {
          started = true;
          return probeClient({});
        },
      );

      assert.deepEqual(rated, [`${ProviderDriverKind.make("githubCopilot")}@1.0.100`]);
      assert.isFalse(started);
      assert.strictEqual(result.status, "error");
      assert.strictEqual(
        result.message,
        "GitHub Copilot CLI 1.0.100 does not work with this T3 Code release. Update GitHub Copilot CLI to >=1.0.113, then retry.",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// regression: a CLI the SDK refused was reported as an unreadable account, with no fix to try
it.effect("says which side to update when the SDK refuses the CLI's protocol", () =>
  Effect.gen(function* () {
    const binaryPath = yield* fakeCopilot("1.0.130");
    const result = yield* checkGitHubCopilotProviderStatus(
      decodeSettings({ enabled: true, binaryPath }),
      {},
      undefined,
      () =>
        probeClient({
          start: async () => {
            throw new Error(
              "SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 5. Please update your SDK or server to ensure compatibility.",
            );
          },
        }),
    );

    assert.strictEqual(result.status, "error");
    assert.strictEqual(result.version, "1.0.130");
    assert.include(result.message, "Update T3 Code");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("maps Copilot SDK skills to T3 scopes, plugin names, and visibility flags", () => {
  assert.deepEqual(
    gitHubCopilotSkills([
      {
        name: "review",
        description: "Review project code",
        source: "project",
        userInvocable: true,
        enabled: true,
        path: "/repo/.agents/skills/review/SKILL.md",
      },
      {
        name: "review",
        description: "Duplicate shadowed personal skill",
        source: "personal-copilot",
        userInvocable: true,
        enabled: true,
        path: "/home/.copilot/skills/review/SKILL.md",
      },
      {
        name: "winui-code-review",
        commandName: "winui:winui-code-review",
        description: "Review WinUI",
        source: "plugin",
        userInvocable: true,
        enabled: true,
        path: "/home/.copilot/plugins/winui/SKILL.md",
      },
      {
        name: "pr-stack",
        description: "Manage PR stacks",
        source: "builtin",
        userInvocable: false,
        enabled: true,
      },
      {
        name: "grill-me",
        description: "",
        source: "personal-agents",
        userInvocable: true,
        enabled: false,
        path: "/home/.agents/skills/grill-me/SKILL.md",
      },
    ]),
    [
      {
        name: "review",
        description: "Review project code",
        path: "/repo/.agents/skills/review/SKILL.md",
        scope: "project",
        enabled: true,
        userInvocable: true,
      },
      {
        name: "winui:winui-code-review",
        description: "Review WinUI",
        path: "/home/.copilot/plugins/winui/SKILL.md",
        scope: "plugin",
        enabled: true,
        userInvocable: true,
      },
      {
        name: "pr-stack",
        description: "Manage PR stacks",
        path: "copilot:pr-stack",
        scope: "system",
        enabled: true,
        userInvocable: false,
      },
      {
        name: "grill-me",
        path: "/home/.agents/skills/grill-me/SKILL.md",
        scope: "personal",
        enabled: false,
        userInvocable: true,
      },
    ],
  );
});

it.effect("discovers workspace skills for a cwd through the Copilot SDK client", () =>
  Effect.gen(function* () {
    const requestedPaths: Array<ReadonlyArray<string> | undefined> = [];
    const skills = yield* probeGitHubCopilotSkills(
      decodeSettings({ enabled: true, binaryPath: "copilot" }),
      "/repo",
      {},
      () =>
        probeClient({
          discoverSkills: async (projectPaths) => {
            requestedPaths.push(projectPaths);
            return [
              {
                name: "test-t3-app",
                description: "Test T3 web UI",
                source: "project",
                userInvocable: true,
                enabled: true,
                path: "/repo/.agents/skills/test-t3-app/SKILL.md",
              },
            ];
          },
        }),
    );

    assert.deepEqual(requestedPaths, [["/repo"]]);
    assert.deepEqual(skills, [
      {
        name: "test-t3-app",
        description: "Test T3 web UI",
        path: "/repo/.agents/skills/test-t3-app/SKILL.md",
        scope: "project",
        enabled: true,
        userInvocable: true,
      },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("excludes project and inherited skills from account-level skill discovery", () =>
  Effect.gen(function* () {
    const account = yield* readGitHubCopilotAccount(
      probeClient({
        authStatus: async () => ({ isAuthenticated: true, login: "octocat" }),
        listModels: async () => ({ models: [] }),
        getQuota: async () => ({ quotaSnapshots: {} }),
        serverCommands: async () => [],
        discoverSkills: async () => [
          {
            name: "server-cwd-skill",
            description: "Leaked from server cwd",
            source: "project",
            userInvocable: true,
            enabled: true,
            path: "/server/.agents/skills/server-cwd-skill/SKILL.md",
          },
          {
            name: "personal-skill",
            description: "Global skill",
            source: "personal-copilot",
            userInvocable: true,
            enabled: true,
            path: "/home/.copilot/skills/personal-skill/SKILL.md",
          },
        ],
      }),
    );

    assert.isTrue(Option.isSome(account));
    if (Option.isSome(account)) {
      assert.deepEqual(
        account.value.skills.map((skill) => skill.name),
        ["personal-skill"],
      );
    }
  }),
);
