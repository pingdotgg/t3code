import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "@effect/vitest";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  readSpentAccounts,
  routeSelection,
  type SpentAccountWindow,
  staleRoutedDriver,
  staleSelectionDriver,
} from "./accountRouting.ts";

const projectId = ProjectId.make("project-1");
const now = Date.parse("2026-09-03T12:00:00.000Z");
const decodeSettings = Schema.decodeSync(ServerSettings);
const settings = (input: Record<string, unknown> = {}) =>
  decodeSettings({
    providerInstances: {
      claudeAgent: { driver: "claudeAgent" },
      claude_work: { driver: "claudeAgent" },
      claude_home: { driver: "claudeAgent" },
      codex: { driver: "codex" },
    },
    ...input,
  });

const provider = (
  instanceId: string,
  usedPercent: number | null,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(instanceId === "codex" ? "codex" : "claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-03T11:55:00.000Z",
  models: [{ slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...(usedPercent === null
    ? {}
    : {
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
          ],
        },
      }),
  ...overrides,
});

/** An account whose weekly window, days from its reset, has `usedPercent` used. */
const weekly = (instanceId: string, usedPercent: number) =>
  provider(instanceId, null, {
    usageLimits: {
      checkedAt: "2026-09-03T11:55:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: "2026-09-07T12:00:00.000Z",
        },
      ],
    },
  });

const selection = (instanceId: string, model = "claude-opus") => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});

const route = (
  selected: string,
  providers: ReadonlyArray<ServerProvider>,
  extra: {
    model?: string;
    current?: string;
    settings?: ServerSettings;
    load?: Record<string, number>;
    spentUntil?: Record<string, number | ReadonlyArray<SpentAccountWindow>>;
    fallback?: string;
  } = {},
) =>
  routeSelection({
    projectId,
    selection: selection(selected, extra.model),
    ...(extra.current === undefined ? {} : { current: ProviderInstanceId.make(extra.current) }),
    ...(extra.fallback === undefined ? {} : { fallback: selection(extra.fallback) }),
    settings: extra.settings ?? settings(),
    providers,
    now,
    ...(extra.load === undefined
      ? {}
      : {
          load: new Map(
            Object.entries(extra.load).map(([id, count]) => [ProviderInstanceId.make(id), count]),
          ),
        }),
    ...(extra.spentUntil === undefined
      ? {}
      : {
          spentUntil: new Map(
            Object.entries(extra.spentUntil).map(([id, at]) => [ProviderInstanceId.make(id), at]),
          ),
        }),
  }).instanceId;

describe("routeSelection", () => {
  it("starts a new chat on the account of the driver with the most usage left", () => {
    expect(
      route("claudeAgent", [
        provider("claudeAgent", 90),
        provider("claude_work", 10),
        provider("claude_home", 50),
      ]),
    ).toBe("claude_work");
  });

  it("spreads chats across accounts it has no readings for", () => {
    expect(
      route(
        "claudeAgent",
        [
          provider("claudeAgent", null),
          provider("claude_work", null),
          provider("claude_home", null),
        ],
        { load: { claudeAgent: 2, claude_work: 1 } },
      ),
    ).toBe("claude_home");
  });

  it("skips accounts that are signed out, disabled for the project, or lack the model", () => {
    expect(
      route(
        "claudeAgent",
        [
          provider("claudeAgent", 90),
          provider("claude_work", 0, { auth: { status: "unauthenticated" } }),
          provider("claude_home", 0, { models: [] }),
        ],
        {
          settings: settings({
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { claude_home: { enabled: false } } },
            },
          }),
        },
      ),
    ).toBe("claudeAgent");
  });

  it("keeps a thread on its account when a follow-up names another account of the driver", () => {
    expect(
      route("claudeAgent", [provider("claudeAgent", 0), provider("claude_work", 95)], {
        current: "claude_work",
      }),
    ).toBe("claude_work");
  });

  it("moves a thread off a spent account to the one with the most usage left", () => {
    expect(
      route(
        "claudeAgent",
        [provider("claudeAgent", 100), provider("claude_work", 60), provider("claude_home", 10)],
        { current: "claudeAgent" },
      ),
    ).toBe("claude_home");
    const apiKey = provider("claude_work", null, {
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported" },
      },
    });
    const probeFailed = provider("claude_home", null, {
      usageLimits: {
        checkedAt: "2026-09-03T11:55:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    expect(
      route("claudeAgent", [provider("claudeAgent", 100), probeFailed, apiKey], {
        current: "claudeAgent",
      }),
    ).toBe("claude_work");
  });

  it("moves a thread off an account down to its last few percent before a turn fails on it", () => {
    expect(
      route(
        "claudeAgent",
        [weekly("claudeAgent", 98), weekly("claude_work", 60), weekly("claude_home", 30)],
        { current: "claudeAgent" },
      ),
    ).toBe("claude_home");
  });

  it("keeps a thread on its low account while every other account is as low or spent", () => {
    expect(
      route(
        "claudeAgent",
        [weekly("claudeAgent", 97), weekly("claude_work", 99), provider("claude_home", 100)],
        { current: "claudeAgent" },
      ),
    ).toBe("claudeAgent");
  });

  it("moves a low thread only to an account with clearly more room, so it does not flap", () => {
    expect(
      route("claudeAgent", [weekly("claudeAgent", 96), weekly("claude_work", 93)], {
        current: "claudeAgent",
      }),
    ).toBe("claudeAgent");
    expect(
      route("claudeAgent", [weekly("claudeAgent", 96), weekly("claude_work", 89)], {
        current: "claudeAgent",
      }),
    ).toBe("claude_work");
  });

  it("moves a spent thread to a low account rather than leave it on the spent one", () => {
    expect(
      route("claudeAgent", [provider("claudeAgent", 100), weekly("claude_work", 98)], {
        current: "claudeAgent",
      }),
    ).toBe("claude_work");
  });

  it("keeps a thread on its spent account while no other account is known to have room", () => {
    expect(
      route(
        "claudeAgent",
        [provider("claudeAgent", 100), provider("claude_work", 100), provider("claude_home", null)],
        { current: "claudeAgent" },
      ),
    ).toBe("claudeAgent");
  });

  it("reads every instance of a subscription a usage limit stopped as spent until its reset", () => {
    const sameLogin = { auth: { status: "authenticated", email: "dev@example.com" } } as const;
    const providers = [
      provider("claudeAgent", 10, sameLogin),
      provider("claude_work", 10, sameLogin),
      provider("claude_home", 50),
    ];
    const spentUntil = { claudeAgent: now + 60_000 };
    expect(route("claudeAgent", providers, { current: "claude_work", spentUntil })).toBe(
      "claude_home",
    );
    expect(route("claudeAgent", providers, { spentUntil })).toBe("claude_home");
    expect(
      route("claudeAgent", providers, { current: "claude_work", spentUntil: { claudeAgent: now } }),
    ).toBe("claude_work");
  });

  it("routes a thread moving to another driver among that driver's accounts", () => {
    expect(
      route("claude_home", [provider("claude_home", 90), provider("claude_work", 10)], {
        current: "codex",
      }),
    ).toBe("claude_work");
  });

  it("leaves the selection alone when the setting is off", () => {
    expect(
      route("claudeAgent", [provider("claudeAgent", 90), provider("claude_work", 10)], {
        settings: settings({ autoPickProviderAccounts: false }),
      }),
    ).toBe("claudeAgent");
  });

  it("routes Antigravity accounts by the selected model's quota pool and catalog support", () => {
    const agSettings = settings({
      providerInstances: {
        antigravity: { driver: "antigravity", enabled: true },
        antigravity_extra: { driver: "antigravity", enabled: true },
      },
    });
    const agAccount = (
      instanceId: string,
      geminiUsed: number,
      thirdPartyUsed: number,
      models: ReadonlyArray<string>,
    ) =>
      provider(instanceId, null, {
        driver: ProviderDriverKind.make("antigravity"),
        models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini 5h",
              usedPercent: geminiUsed,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "3P 5h",
              usedPercent: thirdPartyUsed,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
          ],
        },
      });
    const accounts = [
      agAccount("antigravity", 10, 100, ["gemini-4-neon", "claude-opus-5-5"]),
      agAccount("antigravity_extra", 80, 15, [
        "gemini-4-neon",
        "gemini-4-carbon",
        "claude-opus-5-5",
      ]),
    ];

    // Gemini chat uses the gemini-* pool and ignores the spent 3p-* pool on antigravity.
    expect(route("antigravity", accounts, { model: "gemini-4-neon", settings: agSettings })).toBe(
      "antigravity",
    );
    // Claude chat on Antigravity uses the 3p-* pool and leaves the 3p-spent account.
    expect(
      route("antigravity", accounts, {
        model: "claude-opus-5-5",
        current: "antigravity",
        settings: agSettings,
      }),
    ).toBe("antigravity_extra");
    // Switching an existing thread to a model current does not offer moves to an account that does.
    expect(
      route("antigravity", accounts, {
        model: "gemini-4-carbon",
        current: "antigravity",
        settings: agSettings,
      }),
    ).toBe("antigravity_extra");
    // A usage-limit failure on Antigravity's Gemini pool leaves its Claude/GPT pool usable.
    expect(
      route("antigravity", accounts, {
        model: "claude-opus-5-5",
        current: "antigravity_extra",
        settings: agSettings,
        spentUntil: {
          antigravity_extra: [{ resetAt: now + 60_000, model: "gemini-4-neon" }],
        },
      }),
    ).toBe("antigravity_extra");
    expect(
      route("antigravity", accounts, {
        model: "gemini-4-neon",
        current: "antigravity",
        settings: agSettings,
        spentUntil: {
          antigravity: [{ resetAt: now + 60_000, model: "gemini-4-neon" }],
        },
      }),
    ).toBe("antigravity_extra");
    // Each account resolves `antigravity-default` to its own default model's quota pool.
    const defaultAliasAccounts = [
      provider("antigravity", null, {
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          {
            slug: "gemini-4-neon",
            name: "Gemini 4 Neon",
            aliases: ["antigravity-default"],
            isCustom: false,
            capabilities: null,
          },
        ],
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini 5h",
              usedPercent: 90,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "3P 5h",
              usedPercent: 0,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
          ],
        },
      }),
      provider("antigravity_extra", null, {
        driver: ProviderDriverKind.make("antigravity"),
        models: [
          {
            slug: "claude-opus-5-5",
            name: "Claude Opus",
            aliases: ["antigravity-default"],
            isCustom: false,
            capabilities: null,
          },
        ],
        usageLimits: {
          checkedAt: "2026-09-03T11:55:00.000Z",
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini 5h",
              usedPercent: 0,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "3P 5h",
              usedPercent: 100,
              resetsAt: "2026-09-03T14:00:00.000Z",
            },
          ],
        },
      }),
    ];
    expect(
      route("antigravity", defaultAliasAccounts, {
        model: "antigravity-default",
        settings: agSettings,
      }),
    ).toBe("antigravity");
  });
});

describe("routeSelection with a fallback", () => {
  const opencode = (usedPercent: number | null) =>
    provider("opencode", usedPercent, { driver: ProviderDriverKind.make("opencode") });
  const antigravity = provider("antigravity", null, {
    driver: ProviderDriverKind.make("antigravity"),
  });

  it("runs a delegated task on its parent's account when the target has no usage left", () => {
    expect(
      route("opencode", [opencode(100), provider("claudeAgent", 10)], { fallback: "claudeAgent" }),
    ).toBe("claudeAgent");
  });

  it("routes the fallback among its driver's accounts", () => {
    expect(
      route("opencode", [opencode(100), provider("claudeAgent", 90), provider("claude_work", 10)], {
        fallback: "claudeAgent",
      }),
    ).toBe("claude_work");
  });

  it("falls back from a provider a usage limit stopped until its reset", () => {
    const providers = [antigravity, provider("claudeAgent", 10)];
    expect(
      route("antigravity", providers, {
        fallback: "claudeAgent",
        spentUntil: { antigravity: now + 60_000 },
      }),
    ).toBe("claudeAgent");
    expect(
      route("antigravity", providers, {
        fallback: "claudeAgent",
        spentUntil: { antigravity: now },
      }),
    ).toBe("antigravity");
  });

  it("keeps the target while it has usage left or its usage is unknown", () => {
    expect(
      route("opencode", [opencode(40), provider("claudeAgent", 10)], { fallback: "claudeAgent" }),
    ).toBe("opencode");
    expect(
      route("antigravity", [antigravity, provider("claudeAgent", 10)], { fallback: "claudeAgent" }),
    ).toBe("antigravity");
  });

  it("keeps the target when the fallback has no usage left either", () => {
    expect(
      route("opencode", [opencode(100), provider("claudeAgent", 100)], { fallback: "claudeAgent" }),
    ).toBe("opencode");
  });
});

describe("routeSelection with configured fallback models", () => {
  const instance = (instanceId: string, driver: string, usedPercent: number | null) =>
    provider(instanceId, usedPercent, { driver: ProviderDriverKind.make(driver), models: [] });
  const gpt = selection("codex", "gpt-6.1-sol");
  const gemini = selection("antigravity", "gemini-4-neon");
  const deepseek = selection("opencode", "deepseek/v4");
  const fallbackSettings = (input: Record<string, unknown> = {}) =>
    settings({
      providerInstances: {
        claudeAgent: { driver: "claudeAgent" },
        claude_work: { driver: "claudeAgent" },
        codex: { driver: "codex" },
        antigravity: { driver: "antigravity", enabled: true },
        opencode: { driver: "opencode", enabled: true },
      },
      fallbackModelSelections: [gpt, gemini, deepseek],
      ...input,
    });
  const spentClaude = [provider("claudeAgent", 100), provider("claude_work", 100)];
  const routeWith = (
    providers: ReadonlyArray<ServerProvider>,
    input: {
      readonly settings?: ServerSettings;
      readonly allowConfiguredFallbacks?: boolean;
      readonly excludeModelFamilies?: ReadonlySet<string>;
      readonly selected?: ReturnType<typeof selection>;
    } = {},
  ) =>
    routeSelection({
      projectId,
      selection: input.selected ?? selection("claudeAgent"),
      current: (input.selected ?? selection("claudeAgent")).instanceId,
      allowConfiguredFallbacks: input.allowConfiguredFallbacks ?? true,
      ...(input.excludeModelFamilies === undefined
        ? {}
        : { excludeModelFamilies: input.excludeModelFamilies }),
      settings: input.settings ?? fallbackSettings(),
      providers,
      now,
    });

  it("moves a chat whose driver is spent to the first fallback in order with room", () => {
    const usable = [instance("codex", "codex", 10), instance("antigravity", "antigravity", 10)];
    expect(routeWith([...spentClaude, ...usable])).toEqual(gpt);
    expect(
      routeWith(
        [
          ...spentClaude,
          instance("codex", "codex", 10),
          instance("antigravity", "antigravity", 10),
          instance("opencode", "opencode", 10),
        ].map((entry) =>
          entry.instanceId === "codex"
            ? { ...entry, enabled: false }
            : entry.instanceId === "antigravity"
              ? { ...entry, auth: { status: "unauthenticated" as const } }
              : entry,
        ),
      ),
    ).toEqual(deepseek);
    expect(
      routeWith([
        ...spentClaude,
        instance("codex", "codex", 100),
        instance("antigravity", "antigravity", 10),
      ]),
    ).toEqual(gemini);
  });

  it("stays on a driver while another of its accounts has room", () => {
    expect(
      routeWith([
        provider("claudeAgent", 100),
        provider("claude_work", 10),
        instance("codex", "codex", 10),
      ]).instanceId,
    ).toBe("claude_work");
  });

  it("falls back even when this host does not pick accounts", () => {
    const providers = [...spentClaude, instance("codex", "codex", 10)];
    expect(
      routeWith(providers, { settings: fallbackSettings({ autoPickProviderAccounts: false }) }),
    ).toEqual(gpt);
  });

  it("keeps a pinned chat on its driver, still rotating its accounts", () => {
    const usable = instance("codex", "codex", 10);
    expect(
      routeWith([...spentClaude, usable], { allowConfiguredFallbacks: false }).instanceId,
    ).toBe("claudeAgent");
    expect(
      routeWith([provider("claudeAgent", 100), provider("claude_work", 10), usable], {
        allowConfiguredFallbacks: false,
      }).instanceId,
    ).toBe("claude_work");
  });

  it("never falls back onto the model family a review checks", () => {
    const claudeFallback = fallbackSettings({
      fallbackModelSelections: [selection("claude_work"), gemini],
    });
    const reviewer = (antigravityUsed: number) =>
      routeWith(
        [
          instance("codex", "codex", 100),
          provider("claude_work", 10),
          instance("antigravity", "antigravity", antigravityUsed),
        ],
        {
          selected: gpt,
          settings: claudeFallback,
          excludeModelFamilies: new Set(["claude"]),
        },
      );
    expect(reviewer(10)).toEqual(gemini);
    expect(reviewer(100).instanceId).toBe("codex");
  });
});

describe("staleSelectionDriver", () => {
  const opencode = (checkedAt: string, overrides: Partial<ServerProvider> = {}) =>
    provider("opencode", 10, {
      driver: ProviderDriverKind.make("opencode"),
      usageLimits: { checkedAt, windows: [] },
      ...overrides,
    });

  it("names the driver of a selection whose reading is older than fifteen minutes", () => {
    expect(
      staleSelectionDriver([opencode("2026-09-03T11:40:00.000Z")], selection("opencode"), now),
    ).toBe("opencode");
    expect(
      staleSelectionDriver([opencode("2026-09-03T11:55:00.000Z")], selection("opencode"), now),
    ).toBe(undefined);
  });

  it("is undefined for a selection that reports no usage to refresh", () => {
    expect(
      staleSelectionDriver(
        [provider("antigravity", null, { driver: ProviderDriverKind.make("antigravity") })],
        selection("antigravity"),
        now,
      ),
    ).toBe(undefined);
    expect(
      staleSelectionDriver(
        [
          opencode("2026-09-03T11:00:00.000Z", {
            usageLimits: {
              checkedAt: "2026-09-03T11:00:00.000Z",
              windows: [],
              unavailable: { reason: "unsupported" },
            },
          }),
        ],
        selection("opencode"),
        now,
      ),
    ).toBe(undefined);
  });
});

describe("staleRoutedDriver", () => {
  const fresh = (instanceId: string) => provider(instanceId, 10);
  it("names the driver when one of its accounts has an old or missing reading", () => {
    expect(
      staleRoutedDriver(
        [fresh("claudeAgent"), provider("claude_work", null)],
        selection("claudeAgent"),
        now,
      ),
    ).toBe("claudeAgent");
    expect(
      staleRoutedDriver(
        [fresh("claudeAgent"), fresh("claude_work")],
        selection("claudeAgent"),
        now + 20 * 60_000,
      ),
    ).toBe("claudeAgent");
  });

  it("is undefined while every account's reading is recent", () => {
    expect(
      staleRoutedDriver(
        [fresh("claudeAgent"), fresh("claude_work")],
        selection("claudeAgent"),
        now,
      ),
    ).toBe(undefined);
  });
});

it.layer(SqlitePersistence.layerMemory)("readSpentAccounts", (it) => {
  it.effect(
    "scopes Antigravity limit clearing by quota pool for non-default instances and default aliases",
    () =>
      Effect.gen(function* () {
        const extraId = ProviderInstanceId.make("antigravity_extra");
        const extraProvider = provider("antigravity_extra", null, {
          driver: ProviderDriverKind.make("antigravity"),
          models: [
            {
              slug: "gemini-4-neon",
              name: "Gemini 4 Neon",
              aliases: ["antigravity-default"],
              isCustom: false,
              capabilities: null,
            },
            { slug: "claude-opus-5-5", name: "Claude Opus", isCustom: false, capabilities: null },
          ],
        });
        const sql = yield* SqlClient.SqlClient;
        // ProjectionStore stores providerInstanceId in the `provider` column, not the driver kind.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json
          ) VALUES
            ('run-fail', 'thread-1', 1, 'antigravity_extra', 'antigravity_extra', 'failed',
              '2026-09-03T11:00:00.000Z', '{"modelSelection":{"instanceId":"antigravity_extra","model":"gemini-4-neon"}}'),
            ('run-claude-ok', 'thread-2', 1, 'antigravity_extra', 'antigravity_extra', 'completed',
              '2026-09-03T11:30:00.000Z', '{"modelSelection":{"instanceId":"antigravity_extra","model":"claude-opus-5-5"}}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES
            ('item-fail', 'thread-1', 'run-fail', 1, 'error', 'failed',
              '2026-09-03T11:05:00.000Z', '{"failure":{"class":"usage_limit","resetAt":"2026-09-03T15:00:00.000Z"}}')
        `;

        // A completed Claude run does not clear a Gemini failure on a non-default Antigravity instance.
        const afterClaude = yield* readSpentAccounts(sql, [extraProvider], now);
        expect(afterClaude.get(extraId)).toEqual([
          { resetAt: Date.parse("2026-09-03T15:00:00.000Z"), model: "gemini-4-neon" },
        ]);

        // A later completed run on `antigravity-default` (resolving to Gemini) clears the Gemini failure.
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json
          ) VALUES
            ('run-default-ok', 'thread-3', 1, 'antigravity_extra', 'antigravity_extra', 'completed',
              '2026-09-03T11:45:00.000Z', '{"modelSelection":{"instanceId":"antigravity_extra","model":"antigravity-default"}}')
        `;
        const afterDefault = yield* readSpentAccounts(sql, [extraProvider], now);
        expect(afterDefault.get(extraId)).toBeUndefined();
      }),
  );
});
