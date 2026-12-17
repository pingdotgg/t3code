import { assert, it } from "@effect/vitest";
import type { Model, ModelBillingTokenPrices } from "@microsoft/copilot-sdk";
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

import {
  resolveQuotaResetDate,
  type CopilotSdkClient,
  type CopilotSdkSkill,
} from "./copilotSdkClient.ts";
import { GitHubCopilotSettings } from "../settings.ts";
import {
  checkGitHubCopilotProviderStatus,
  gitHubCopilotAuth,
  gitHubCopilotModels,
  gitHubCopilotSkills,
  gitHubCopilotSlashCommands,
  gitHubCopilotUsageLimits,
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

it("says what the long context window costs only when it costs more than Default", () => {
  const longOption = (tokenPrices: ModelBillingTokenPrices) => {
    const [descriptor] =
      gitHubCopilotModels({ models: [model({ id: "tiered", billing: { tokenPrices } })] })[0]
        ?.capabilities?.optionDescriptors ?? [];
    return descriptor?.type === "select"
      ? descriptor.options.find((option) => option.id === "long_context")?.description
      : undefined;
  };
  assert.strictEqual(
    longOption({
      inputPrice: 2,
      outputPrice: 10,
      maxPromptTokens: 272_000,
      longContext: { inputPrice: 4, outputPrice: 20 },
    }),
    "2x above 272K",
  );
  assert.strictEqual(
    longOption({
      inputPrice: 2,
      outputPrice: 10,
      longContext: { inputPrice: 4, outputPrice: 12.5 },
    }),
    "2x in, 1.25x out past Default",
  );
  assert.isUndefined(
    longOption({
      inputPrice: 2,
      outputPrice: 10,
      longContext: { inputPrice: 2, outputPrice: 10 },
    }),
  );
  assert.strictEqual(
    longOption({
      inputPrice: 2,
      outputPrice: 10,
      maxPromptTokens: 272_000,
      longContext: { inputPrice: 4, outputPrice: 10 },
    }),
    "2x in, 1x out above 272K",
  );
  assert.isUndefined(longOption({ inputPrice: 2, longContext: { inputPrice: 4 } }));
  assert.isUndefined(longOption({ longContext: { maxPromptTokens: 1_000_000 } }));
});

it("lists skills under the name a thread runs them by, without those a Copilot command shadows", () => {
  const skill = (overrides: Partial<CopilotSdkSkill>) =>
    ({
      name: "s",
      description: "Does a thing.",
      source: "project",
      userInvocable: true,
      enabled: true,
      ...overrides,
    }) as CopilotSdkSkill;
  assert.deepEqual(
    gitHubCopilotSkills(
      [
        skill({ name: "grilling", source: "personal-copilot", path: "/home/me/grilling/SKILL.md" }),
        skill({
          name: "csharp-expert",
          commandName: "dotnet:csharp-expert",
          source: "plugin",
          path: "/plugins/dotnet/csharp-expert/SKILL.md",
        }),
        skill({ name: "Review", path: "/repo/.github/skills/review/SKILL.md" }),
        skill({ name: "quit", path: "/repo/.github/skills/quit/SKILL.md" }),
        skill({ name: "session", path: "/repo/.github/skills/session/SKILL.md" }),
        skill({ name: "nowhere" }),
      ],
      [
        { name: "review", description: "" },
        { name: "exit", description: "", aliases: ["quit"] },
        { name: "session", description: "" },
      ],
    ),
    [
      {
        name: "grilling",
        description: "Does a thing.",
        path: "/home/me/grilling/SKILL.md",
        scope: "personal",
        enabled: true,
        userInvocable: true,
      },
      {
        name: "dotnet:csharp-expert",
        description: "Does a thing.",
        path: "/plugins/dotnet/csharp-expert/SKILL.md",
        scope: "plugin",
        enabled: true,
        userInvocable: true,
      },
    ],
  );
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
        // A plan without this allowance must not read as used up.
        completions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 0,
          usedRequests: 0,
          usageAllowedWithExhaustedQuota: false,
          remainingPercentage: 0,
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

it("keeps one /compact and one /model, since T3 has its own", () => {
  const commands = gitHubCopilotSlashCommands([
    { name: "compact", description: "Copilot's" },
    { name: "model", description: "Copilot's" },
    { name: "allow-all", description: "Copilot's" },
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
